import { reactive } from 'vue'
import { drawDownstreamChart } from '../lib/DownstreamFloodChart'
import { FLOOD_PRESETS, inflowAt, type RoutingSample } from '../lib/FloodRouting'
import { ROUTING_CHART_COLORS, drawRoutingChart } from '../lib/FloodRoutingChart'
import type { SceneUi, SceneUiState } from './SceneUi'

/**
 * A stand-in scene for the preview page (`ui-preview.html`): the same state and
 * actions as the real one, moved along by a timer with made-up numbers, and
 * the two charts drawn by the scene's own chart code.
 */
export function createMockSceneUi(): SceneUi {
  const BASE = 2068
  const GAUGE = [
    { id: 'dead', name: '死水位', elevation: 2081, color: '#90a4ae' },
    { id: 'floodLimit', name: '汛限水位', elevation: 2100, color: '#4fc3f7' },
    { id: 'normal', name: '正常蓄水位', elevation: 2104, color: '#66bb6a' },
    { id: 'design', name: '设计洪水位', elevation: 2106.5, color: '#ffa726' },
    { id: 'check', name: '校核洪水位', elevation: 2108.2, color: '#ef5350' },
    { id: 'crest', name: '坝顶', elevation: 2112, color: '#e0e0e0' }
  ]
  const state: SceneUiState = reactive<SceneUiState>({
    ready: true,
    time: { hour: 17, day: 317, daysInYear: 365, year: 2026, night: false },
    weather: {
      kind: 'clear',
      kinds: [
        { id: 'clear', label: '晴' },
        { id: 'rain', label: '雨' },
        { id: 'snow', label: '雪' },
        { id: 'fog', label: '雾' },
        { id: 'wind', label: '风' }
      ]
    },
    season: {
      id: 'autumn',
      options: [
        { id: 'spring', label: '春' },
        { id: 'summer', label: '夏' },
        { id: 'autumn', label: '秋' },
        { id: 'winter', label: '冬' }
      ],
      followsDate: true,
      autoCycle: false,
      cycleSeconds: 20
    },
    night: {
      lights: true,
      lightIntensity: 1,
      roadHighlightAvailable: true,
      roadHighlight: true,
      moonFollowsDate: true,
      moonPhase: 0.39
    },
    clouds: { available: true, visible: true, coverage: 0.5 },
    water: {
      available: true,
      rise: 32,
      maxRise: 42,
      rising: false,
      speed: 2,
      elevation: BASE + 32,
      depthShown: true,
      depthClasses: [
        { color: '#a9dccb', label: '0 – 5 m' },
        { color: '#74c3c0', label: '5 – 10 m' },
        { color: '#4a9fb6', label: '10 – 20 m' },
        { color: '#3a7ba6', label: '20 – 40 m' },
        { color: '#33608f', label: '40 m 以上' }
      ],
      gaugeShown: true,
      levels: GAUGE.map((level) => ({ ...level, delta: BASE + 32 - level.elevation }))
    },
    spillway: { open: false, openingPct: 0, gatePct: 0, discharge: 0, head: 0, velocity: 0, regime: '关闭' },
    routing: {
      available: true,
      presetId: 'design',
      presets: FLOOD_PRESETS.map(({ id, name, peak }) => ({ id, name, peak })),
      mode: 'auto',
      modes: [
        { id: 'manual', label: '手动（按面板开度）' },
        { id: 'auto', label: '自动（汛限水位控制）' }
      ],
      start: 'floodLimit',
      speed: 2,
      speeds: [0.5, 1, 2, 4, 8],
      running: false,
      chartColors: { ...ROUTING_CHART_COLORS },
      status: {
        active: false,
        finished: false,
        hour: 0,
        duration: 72,
        level: 2100,
        inflow: 40,
        outflow: 40,
        opening: 0,
        peakInflow: 0,
        peakOutflow: 0,
        maxLevel: 2100,
        maxLevelHour: 0,
        shownLimit: BASE + 42,
        checkLevel: 2108.2
      }
    },
    downstream: {
      shown: false,
      source: 'linked',
      manualQ: 1500,
      baseFlow: 40,
      depth: false,
      depthClasses: [
        { color: '#f4e27a', label: '0 – 0.5 m' },
        { color: '#f2b84b', label: '0.5 – 1 m' },
        { color: '#e8803a', label: '1 – 2 m' },
        { color: '#d2462f', label: '2 – 3 m' },
        { color: '#8e2440', label: '3 m 以上' }
      ],
      status: {
        building: false,
        ready: false,
        discharge: 0,
        floodedArea: 0,
        floodedDepth: 0,
        maxRise: 0,
        maxRiseAt: 0,
        length: 6200
      }
    },
    tower: { layerCount: 7, shown: 7, playing: false },
    damFe: {
      mode: 'original',
      shown: false,
      loading: false,
      progress: 0,
      error: null,
      cellCount: 0,
      view: 'stress',
      deform: true,
      deformScale: 100,
      maxDisplacementM: 0,
      stressMinMPa: 0.007081048563122749,
      stressMaxMPa: 2.656383514404297,
      stressLegend: [
        { label: '0.007', color: '#2c5be6' },
        { label: '0.89', color: '#1fc07a' },
        { label: '1.77', color: '#ffd93b' },
        { label: '2.66 MPa', color: '#e6392f' }
      ]
    },
    views: [
      { id: 'overview', label: '全景' },
      { id: 'dam', label: '大坝' },
      { id: 'spillway', label: '泄洪洞' },
      { id: 'tower', label: '进水塔' },
      { id: 'downstream', label: '下游河道' }
    ]
  }) as SceneUiState

  let routingCanvas: HTMLCanvasElement | null = null
  let downstreamCanvas: HTMLCanvasElement | null = null
  let samples: RoutingSample[] = []
  let hourBeforeNight = 17

  const preset = () => FLOOD_PRESETS.find((item) => item.id === state.routing.presetId) ?? FLOOD_PRESETS[0]

  const syncWater = () => {
    const water = state.water
    water.elevation = BASE + water.rise
    water.levels = GAUGE.map((level) => ({ ...level, delta: BASE + water.rise - level.elevation }))
  }

  const drawRouting = () => {
    if (!routingCanvas) return
    const status = state.routing.status
    drawRoutingChart(routingCanvas, {
      preset: preset(),
      samples,
      hour: status.hour,
      levelMin: 2097,
      levelMax: 2113,
      marks: GAUGE.filter((level) => ['floodLimit', 'design', 'check', 'crest'].includes(level.id)).map((level) => ({
        level: level.elevation,
        color: level.color,
        label: level.name.slice(0, 2)
      }))
    })
  }

  const drawDownstream = () => {
    if (!downstreamCanvas) return
    const q = state.downstream.status.discharge
    const count = 120
    const chainages = Array.from({ length: count }, (_, i) => (i * state.downstream.status.length) / (count - 1))
    const rises = chainages.map(
      (c, i) => (q / 1500) * (2.2 + 1.6 * Math.sin(i * 0.21) * Math.exp(-c / 5000) + 0.8 * Math.sin(i * 0.07))
    )
    drawDownstreamChart(downstreamCanvas, { chainages, rises })
  }

  const refreshDownstream = () => {
    const d = state.downstream
    if (!d.shown) return
    const q = d.source === 'manual' ? d.manualQ : state.spillway.discharge + d.baseFlow
    d.status.discharge = q
    d.status.floodedArea = 0.00034 * Math.max(q - 60, 0)
    d.status.floodedDepth = Math.pow(Math.max(q - 60, 0) / 400, 0.6) * 1.8
    d.status.maxRise = Math.pow(q / 400, 0.6) * 2.1
    d.status.maxRiseAt = 1840
    drawDownstream()
  }

  const STEP = 0.1
  window.setInterval(() => {
    // The gate moves toward the opening asked for.
    const sp = state.spillway
    const goal = sp.openingPct
    if (sp.gatePct !== goal) sp.gatePct += Math.sign(goal - sp.gatePct) * Math.min(Math.abs(goal - sp.gatePct), 2)
    const head = Math.max(state.water.elevation! - 2084, 0)
    sp.head = sp.gatePct > 0 ? head : 0
    sp.discharge = sp.gatePct > 0 ? 26 * (sp.gatePct / 100) * Math.pow(head, 1.2) : 0
    sp.velocity = sp.gatePct > 0 ? Math.sqrt(19.6 * head) * 0.92 : 0
    sp.regime = sp.gatePct <= 0 ? '关闭' : sp.gatePct < 70 ? '闸孔出流' : '堰流'

    const water = state.water
    if (water.rising) {
      water.rise = Math.min(water.rise + water.speed * STEP, water.maxRise)
      if (water.rise >= water.maxRise) water.rising = false
      syncWater()
    }

    const routing = state.routing
    if (routing.running) {
      const status = routing.status
      status.hour = Math.min(status.hour + routing.speed * STEP, status.duration)
      status.inflow = inflowAt(preset(), status.hour)
      const over = Math.max(status.level - 2100, 0)
      status.opening = routing.mode === 'auto' ? Math.min(over / 4, 1) : sp.openingPct / 100
      status.outflow = 40 + status.opening * 1500 * Math.sqrt(Math.max(status.level - 2084, 1) / 22)
      status.level += ((status.inflow - status.outflow) * routing.speed * STEP * 3600) / 9e6
      status.peakInflow = Math.max(status.peakInflow, status.inflow)
      status.peakOutflow = Math.max(status.peakOutflow, status.outflow)
      if (status.level > status.maxLevel) {
        status.maxLevel = status.level
        status.maxLevelHour = status.hour
      }
      samples.push({ hour: status.hour, inflow: status.inflow, outflow: status.outflow, level: status.level })
      if (status.hour >= status.duration) {
        status.finished = true
        routing.running = false
      }
      drawRouting()
    }

    const tower = state.tower
    if (tower.playing) {
      tower.shown = Math.min(tower.shown + (Math.random() < 0.25 ? 1 : 0), tower.layerCount)
      if (tower.shown >= tower.layerCount) tower.playing = false
    }

    if (state.downstream.shown && state.downstream.source === 'linked') refreshDownstream()
  }, STEP * 1000)

  const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max)

  return {
    state,
    actions: {
      setHour(hour) {
        state.time.hour = clamp(hour, 0, 24)
      },
      setDay(day) {
        state.time.day = clamp(Math.round(day), 1, state.time.daysInYear)
        if (state.night.moonFollowsDate) state.night.moonPhase = (((state.time.day - 305.5) / 29.53) % 1 + 1) % 1
        if (state.season.followsDate) {
          state.season.id = ['winter', 'spring', 'summer', 'autumn'][Math.floor(((state.time.day + 31) % 365) / 91.25)] ?? 'winter'
        }
      },
      setNight(night) {
        if (night === state.time.night) return
        state.time.night = night
        if (night) {
          hourBeforeNight = state.time.hour
          state.time.hour = 21
        } else {
          state.time.hour = hourBeforeNight
        }
      },
      setWeather(kind) {
        state.weather.kind = kind
      },
      setSeason(id) {
        state.season.id = id
        state.season.followsDate = false
      },
      setSeasonFollowsDate(value) {
        state.season.followsDate = value
      },
      setSeasonAutoCycle(value) {
        state.season.autoCycle = value
      },
      setSeasonCycleSeconds(seconds) {
        state.season.cycleSeconds = clamp(seconds, 8, 120)
      },
      setNightLights(value) {
        state.night.lights = value
      },
      setNightLightIntensity(value) {
        state.night.lightIntensity = clamp(value, 0, 3)
      },
      setRoadHighlight(value) {
        state.night.roadHighlight = value
      },
      setMoonFollowsDate(value) {
        state.night.moonFollowsDate = value
      },
      setMoonPhase(phase) {
        state.night.moonPhase = clamp(phase, 0, 1)
        state.night.moonFollowsDate = false
      },
      setCloudsVisible(value) {
        state.clouds.visible = value
      },
      setCloudCoverage(value) {
        state.clouds.coverage = clamp(value, 0, 1)
      },
      playWaterRise() {
        if (state.water.rise >= state.water.maxRise) state.water.rise = 0
        state.water.rising = true
      },
      pauseWaterRise() {
        state.water.rising = false
      },
      resetWaterRise() {
        state.water.rising = false
        state.water.rise = 0
        syncWater()
      },
      setWaterRise(metres) {
        state.water.rising = false
        state.water.rise = clamp(metres, 0, state.water.maxRise)
        syncWater()
      },
      setWaterRiseSpeed(metresPerSecond) {
        state.water.speed = clamp(metresPerSecond, 0.2, 20)
      },
      setWaterDepthShown(value) {
        state.water.depthShown = value
      },
      setGaugeShown(value) {
        state.water.gaugeShown = value
      },
      setSpillwayOpen(open) {
        state.spillway.open = open
        state.spillway.openingPct = open ? 100 : 0
      },
      setSpillwayOpening(share) {
        state.spillway.openingPct = Math.round(clamp(share, 0, 1) * 100)
        state.spillway.open = state.spillway.openingPct > 0
      },
      setRoutingPreset(id) {
        state.routing.presetId = id
      },
      setRoutingMode(mode) {
        state.routing.mode = mode
      },
      setRoutingStart(start) {
        state.routing.start = start
      },
      setRoutingSpeed(speed) {
        state.routing.speed = speed
      },
      startRouting() {
        const status = state.routing.status
        if (!status.active || status.finished) {
          samples = []
          Object.assign(status, {
            active: true,
            finished: false,
            hour: 0,
            duration: preset().duration,
            level: state.routing.start === 'floodLimit' ? 2100 : state.water.elevation ?? 2100,
            peakInflow: 0,
            peakOutflow: 0,
            maxLevelHour: 0
          })
          status.maxLevel = status.level
        }
        state.routing.running = true
      },
      pauseRouting() {
        state.routing.running = false
      },
      resetRouting() {
        state.routing.running = false
        samples = []
        Object.assign(state.routing.status, { active: false, finished: false, hour: 0, peakInflow: 0, peakOutflow: 0 })
        if (routingCanvas) routingCanvas.getContext('2d')?.clearRect(0, 0, routingCanvas.width, routingCanvas.height)
      },
      attachRoutingChart(canvas) {
        routingCanvas = canvas
        if (canvas) requestAnimationFrame(drawRouting)
      },
      setDownstreamShown(value) {
        const d = state.downstream
        if (!value) {
          d.shown = false
          return
        }
        if (d.status.ready) {
          d.shown = true
          refreshDownstream()
          return
        }
        d.status.building = true
        window.setTimeout(() => {
          d.status.building = false
          d.status.ready = true
          d.shown = true
          refreshDownstream()
        }, 900)
      },
      setDownstreamSource(source) {
        state.downstream.source = source
        refreshDownstream()
      },
      setDownstreamManualQ(discharge) {
        state.downstream.manualQ = clamp(discharge, 0, 5000)
        refreshDownstream()
      },
      setDownstreamDepth(value) {
        state.downstream.depth = value
      },
      attachDownstreamChart(canvas) {
        downstreamCanvas = canvas
        if (canvas) requestAnimationFrame(drawDownstream)
      },
      playTower() {
        state.tower.shown = 0
        state.tower.playing = true
      },
      showTowerLayers(count) {
        state.tower.playing = false
        state.tower.shown = clamp(Math.round(count), 0, state.tower.layerCount)
      },
      setDamFeMode(mode) {
        const fe = state.damFe
        if (mode === 'original') {
          fe.mode = 'original'
          fe.shown = false
          fe.loading = false
          fe.progress = 0
          fe.error = null
          return
        }
        if (fe.mode === 'voxel' && fe.shown) return
        fe.mode = 'voxel'
        fe.error = null
        if (fe.cellCount > 0) {
          fe.shown = true
          return
        }
        fe.loading = true
        fe.progress = 0.1
        window.setTimeout(() => {
          if (fe.mode !== 'voxel') return
          fe.loading = false
          fe.progress = 1
          fe.cellCount = 393652
          fe.maxDisplacementM = 0.030014
          fe.shown = true
        }, 900)
      },
      retryDamFe() {
        const fe = state.damFe
        fe.cellCount = 0
        fe.error = null
        fe.mode = 'original'
        this.setDamFeMode('voxel')
      },
      setDamFeView(view) {
        state.damFe.view = view
      },
      setDamFeDeform(value) {
        state.damFe.deform = value
      },
      setDamFeDeformScale(scale) {
        state.damFe.deformScale = clamp(Math.round(scale), 0, 300)
      },
      flyToView(id) {
        console.info('[mock] flyToView', id)
      }
    }
  }
}
