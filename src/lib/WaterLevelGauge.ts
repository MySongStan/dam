import * as THREE from 'three/webgpu'
import { color, floor, fract, mix, mod, positionWorld, step } from 'three/tsl'
import { Text, configureTextBuilder } from 'troika-three-text-webgpu'

/**
 * A staff gauge standing in the reservoir in front of the dam, with the
 * reservoir's characteristic levels (dead level, flood-limit level, normal
 * pool, design and check flood levels, dam crest) marked on it and a marker
 * that rides on the water.
 *
 * The post is painted like a real staff gauge: red and white metre bands,
 * with a dark line every five metres. Each characteristic level is an arm
 * sticking out from the post in its own colour, with its name and elevation
 * beside it; levels the water has reached are drawn solid, the others faint.
 * Labels keep the same size on screen at any distance and push apart when
 * they would overlap.
 */

export interface GaugeLevel {
  /** Stable key, e.g. `normal`. */
  id: string
  /** Shown on the label, e.g. 正常蓄水位. */
  name: string
  /** Absolute elevation in metres (world y). */
  elevation: number
  /** CSS colour of the arm and label. */
  color: string
}

export interface WaterLevelGaugeOptions {
  /** World point on the reservoir surface at the dam, at its own level. */
  anchor: THREE.Vector3
  /** Horizontal unit vector pointing downstream, through the dam. */
  downstream: THREE.Vector3
  /** Lowest elevation the post shows. */
  bottom: number
  /** Dam crest elevation; the post reaches a little above it. */
  crest: number
  levels: GaugeLevel[]
  /** URL of a font that covers every character the labels use. */
  fontUrl: string
  /** How far upstream of `anchor` the post stands, in metres. */
  upstreamOffset?: number
  renderOrder?: number
}

export interface WaterLevelGaugeHandle {
  /** Everything drawn; add to the scene root (it is in world coordinates). */
  readonly object: THREE.Group
  visible: boolean
  readonly levels: readonly GaugeLevel[]
  setLevels: (levels: GaugeLevel[]) => void
  /** Current water elevation, in metres. */
  setWaterLevel: (elevation: number) => void
  /** Once a frame. `heightPx` is the height of the picture in CSS pixels. */
  update: (camera: THREE.PerspectiveCamera, heightPx: number) => void
  dispose: () => void
}

/**
 * Placeholder characteristic levels for when the scene config gives none:
 * spread between the river level at the dam (`base`) and the highest pool the
 * scene can show (`full`), so the water can reach every one of them.
 */
export function defaultGaugeLevels(base: number, full: number, crest: number): GaugeLevel[] {
  const round = (value: number) => Math.round(value * 10) / 10
  return [
    { id: 'dead', name: '死水位', elevation: round(base + (full - base) * 0.3), color: '#8d9aa6' },
    { id: 'floodLimit', name: '汛限水位', elevation: round(full - 13), color: '#4fc3f7' },
    { id: 'normal', name: '正常蓄水位', elevation: round(full - 8), color: '#66bb6a' },
    { id: 'design', name: '设计洪水位', elevation: round(full - 3.5), color: '#ffa726' },
    { id: 'check', name: '校核洪水位', elevation: round(full - 0.5), color: '#ef5350' },
    { id: 'crest', name: '坝顶高程', elevation: Math.round(crest * 10) / 10, color: '#e0e0e0' }
  ]
}

const POST_WIDTH = 1.6
const ARM_LENGTH = 34
const ARM_THICKNESS = 0.7
/** Label height on screen, CSS pixels. */
const LABEL_PX = 15
const SCALE_PX = 11
/** Labels are hidden beyond this distance from the camera. */
const FADE_START = 3500
const FADE_END = 5000
/** Gap kept between labels on screen, as a share of their height. */
const LABEL_GAP = 1.25

let fontConfigured = false

function makeLabel(text: string, fill: string, renderOrder: number): Text {
  const label = new Text()
  label.text = text
  label.fontSize = 1
  label.color = fill
  label.outlineWidth = '14%'
  label.outlineColor = '#0b1015'
  label.outlineOpacity = 0.85
  label.anchorY = 'middle'
  label.billboard = true
  label.whiteSpace = 'nowrap'
  label.renderOrder = renderOrder
  label.frustumCulled = false
  // Readable over the dam and the hills behind it.
  const material = label.material as THREE.Material
  material.depthTest = false
  material.depthWrite = false
  return label
}

function signed(value: number): string {
  return `${value >= 0 ? '+' : '-'}${Math.abs(value).toFixed(1)}`
}

export function createWaterLevelGauge(options: WaterLevelGaugeOptions): WaterLevelGaugeHandle {
  if (!fontConfigured) {
    configureTextBuilder({ defaultFontURL: options.fontUrl })
    fontConfigured = true
  }
  const renderOrder = options.renderOrder ?? 50
  const group = new THREE.Group()
  group.name = 'WaterLevelGauge'

  const downstream = options.downstream.clone().setY(0).normalize()
  const across = new THREE.Vector3(-downstream.z, 0, downstream.x)
  const foot = options.anchor
    .clone()
    .addScaledVector(downstream, -(options.upstreamOffset ?? 24))
  const bottom = options.bottom
  const top = options.crest + 3

  // --- Post: red/white metre bands, a dark line every 5 m -----------------
  const postMaterial = new THREE.MeshStandardNodeMaterial({ roughness: 0.6, metalness: 0 })
  const y = positionWorld.y
  const band = mod(floor(y), 2)
  const painted = mix(color('#f2f2ee'), color('#c8312a'), band)
  const fiveLine = step(fract(y.div(5)), 0.05)
  postMaterial.colorNode = mix(painted, color('#1d2228'), fiveLine)
  const post = new THREE.Mesh(new THREE.BoxGeometry(POST_WIDTH, top - bottom, POST_WIDTH), postMaterial)
  post.position.set(foot.x, (top + bottom) / 2, foot.z)
  post.lookAt(post.position.clone().add(downstream))
  post.castShadow = true
  post.name = 'WaterLevelGauge_post'
  group.add(post)

  // --- Elevation scale every 10 m, on the far side of the arms ------------
  const scaleLabels: Text[] = []
  for (let e = Math.ceil(bottom / 10) * 10; e <= top; e += 10) {
    const label = makeLabel(`${e}`, '#dfe6ec', renderOrder)
    label.anchorX = 'right'
    label.position.copy(foot).addScaledVector(across, -POST_WIDTH * 1.2).setY(e)
    label.userData.px = SCALE_PX
    scaleLabels.push(label)
    group.add(label)
  }

  // --- Current water level: a collar on the post and a label ---------------
  const collarMaterial = new THREE.MeshBasicNodeMaterial({ color: '#ffd54a' })
  const collar = new THREE.Mesh(new THREE.BoxGeometry(POST_WIDTH * 3, 0.5, POST_WIDTH * 3), collarMaterial)
  collar.quaternion.copy(post.quaternion)
  collar.name = 'WaterLevelGauge_level'
  group.add(collar)
  const waterLabel = makeLabel('', '#ffe082', renderOrder + 1)
  waterLabel.anchorX = 'right'
  waterLabel.userData.px = LABEL_PX
  group.add(waterLabel)

  // --- Characteristic levels ------------------------------------------------
  interface LevelMark {
    level: GaugeLevel
    arm: THREE.Mesh
    material: THREE.MeshBasicNodeMaterial
    label: Text
  }
  let marks: LevelMark[] = []
  const armGeometry = new THREE.BoxGeometry(ARM_LENGTH, ARM_THICKNESS, ARM_THICKNESS)
  armGeometry.translate(ARM_LENGTH / 2 + POST_WIDTH / 2, 0, 0)
  const armBasis = new THREE.Matrix4().makeBasis(across, new THREE.Vector3(0, 1, 0), downstream)

  const clearMarks = () => {
    for (const mark of marks) {
      mark.arm.removeFromParent()
      mark.material.dispose()
      mark.label.removeFromParent()
      mark.label.dispose()
    }
    marks = []
  }

  let waterElevation = options.anchor.y
  let shownLevels: GaugeLevel[] = []

  const setLevels = (levels: GaugeLevel[]) => {
    clearMarks()
    shownLevels = levels
      .filter((level) => Number.isFinite(level.elevation))
      .slice()
      .sort((a, b) => a.elevation - b.elevation)
    for (const level of shownLevels) {
      const material = new THREE.MeshBasicNodeMaterial({ color: level.color, transparent: true })
      const arm = new THREE.Mesh(armGeometry, material)
      arm.quaternion.setFromRotationMatrix(armBasis)
      arm.position.set(foot.x, level.elevation, foot.z)
      arm.renderOrder = renderOrder - 1
      arm.name = `WaterLevelGauge_${level.id}`
      group.add(arm)
      const label = makeLabel(`${level.name} ${level.elevation.toFixed(1)} m`, level.color, renderOrder)
      label.anchorX = 'left'
      label.userData.px = LABEL_PX
      group.add(label)
      marks.push({ level, arm, material, label })
    }
    refreshWater(true)
  }

  let lastWaterText = ''
  const refreshWater = (force = false) => {
    collar.position.set(foot.x, waterElevation, foot.z)
    for (const mark of marks) {
      const reached = waterElevation >= mark.level.elevation - 0.05
      mark.material.opacity = reached ? 1 : 0.45
    }
    // The nearest characteristic level above the water, else the highest one passed.
    const next = shownLevels.find((level) => level.elevation > waterElevation + 0.05)
    const passed = [...shownLevels].reverse().find((level) => level.elevation <= waterElevation + 0.05)
    let detail = ''
    if (next) detail = `距${next.name} ${signed(waterElevation - next.elevation)} m`
    else if (passed) detail = `超${passed.name} ${signed(waterElevation - passed.elevation)} m`
    const text = `当前水位 ${waterElevation.toFixed(1)} m${detail ? `\n${detail}` : ''}`
    if (force || text !== lastWaterText) {
      lastWaterText = text
      waterLabel.text = text
    }
  }

  const setWaterLevel = (elevation: number) => {
    if (!Number.isFinite(elevation)) return
    waterElevation = elevation
    refreshWater()
  }

  setLevels(options.levels)

  const toCamera = new THREE.Vector3()
  const viewDir = new THREE.Vector3()
  const right = new THREE.Vector3()
  const up = new THREE.Vector3(0, 1, 0)
  const facing = new THREE.Vector3()
  const armTurn = new THREE.Matrix4()

  const update = (camera: THREE.PerspectiveCamera, heightPx: number) => {
    if (!group.visible || heightPx <= 0) return
    camera.getWorldDirection(viewDir)
    toCamera.set(foot.x, (top + bottom) / 2, foot.z).sub(camera.position)
    const distance = Math.max(toCamera.dot(viewDir), 1)
    const fade = 1 - THREE.MathUtils.smoothstep(toCamera.length(), FADE_START, FADE_END)
    // World metres per CSS pixel at the gauge.
    const metresPerPx = (2 * distance * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2)) / heightPx
    // Arms and labels turn about the post to stand out to the right on screen,
    // so the two sides never fold onto each other seen edge-on.
    right.setFromMatrixColumn(camera.matrixWorld, 0).setY(0)
    if (right.lengthSq() < 1e-6) right.copy(across)
    right.normalize()
    facing.crossVectors(right, up)
    armTurn.makeBasis(right, up, facing)
    for (const mark of marks) mark.arm.quaternion.setFromRotationMatrix(armTurn)

    const place = (label: Text) => {
      label.visible = fade > 0.01
      label.scale.setScalar((label.userData.px as number) * metresPerPx)
      label.outlineOpacity = 0.85 * fade
    }

    // Level labels: at the end of their arm, pushed up so they never overlap.
    const minGap = LABEL_PX * LABEL_GAP * metresPerPx
    let previous = -Infinity
    for (const mark of marks) {
      const yAt = Math.max(mark.level.elevation, previous + minGap)
      previous = yAt
      mark.label.position.copy(foot).addScaledVector(right, POST_WIDTH / 2 + ARM_LENGTH + 2).setY(yAt)
      place(mark.label)
      if (fade <= 0.01) continue
      const reached = waterElevation >= mark.level.elevation - 0.05
      mark.label.fillOpacity = (reached ? 1 : 0.7) * fade
    }

    // Scale numbers thin out when they would crowd each other.
    const scaleStep = 10 / metresPerPx < SCALE_PX * 1.6 ? (20 / metresPerPx < SCALE_PX * 1.6 ? 50 : 20) : 10
    for (const label of scaleLabels) {
      label.position.copy(foot).addScaledVector(right, -POST_WIDTH * 1.2).setY(label.position.y)
      place(label)
      label.visible &&= Math.round(label.position.y) % scaleStep === 0
      // Numbers under the water are dimmed.
      label.fillOpacity = fade * (label.position.y < waterElevation ? 0.45 : 1)
    }

    waterLabel.position.copy(foot).addScaledVector(right, -POST_WIDTH * 2.5).setY(waterElevation)
    // Clear of the scale numbers.
    waterLabel.position.addScaledVector(right, -SCALE_PX * 4 * metresPerPx)
    place(waterLabel)
    waterLabel.fillOpacity = fade
  }

  const handle: WaterLevelGaugeHandle = {
    object: group,
    get visible() {
      return group.visible
    },
    set visible(value: boolean) {
      group.visible = value
    },
    get levels() {
      return shownLevels
    },
    setLevels,
    setWaterLevel,
    update,
    dispose() {
      clearMarks()
      armGeometry.dispose()
      post.geometry.dispose()
      postMaterial.dispose()
      collar.geometry.dispose()
      collarMaterial.dispose()
      for (const label of scaleLabels) label.dispose()
      waterLabel.dispose()
      group.removeFromParent()
    }
  }
  return handle
}
