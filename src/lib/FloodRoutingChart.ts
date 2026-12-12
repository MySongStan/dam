import { inflowAt, type FloodPreset, type RoutingSample } from './FloodRouting'

/**
 * The routing drawn on a 2D canvas: inflow and outflow against time on the
 * left axis, the pool level on the right axis with the characteristic levels
 * as dashed lines. The whole inflow hydrograph is known in advance and drawn
 * faintly ahead of the present.
 */

export interface RoutingChartInput {
  preset: FloodPreset
  samples: RoutingSample[]
  hour: number
  /** Level axis range, metres. */
  levelMin: number
  levelMax: number
  /** Dashed lines on the level axis. */
  marks: Array<{ level: number; color: string; label: string }>
}

const INFLOW = '#4fc3f7'
const OUTFLOW = '#ffa726'
const LEVEL = '#9be38f'
const GRID = 'rgba(255, 255, 255, 0.12)'
const TEXT = 'rgba(230, 236, 242, 0.75)'

function niceStep(range: number, target: number): number {
  const raw = range / target
  const power = 10 ** Math.floor(Math.log10(raw))
  for (const m of [1, 2, 2.5, 5, 10]) if (m * power >= raw) return m * power
  return 10 * power
}

export function drawRoutingChart(canvas: HTMLCanvasElement, input: RoutingChartInput): void {
  const ratio = window.devicePixelRatio || 1
  const cssWidth = canvas.clientWidth
  const cssHeight = canvas.clientHeight
  if (cssWidth <= 0 || cssHeight <= 0) return
  if (canvas.width !== Math.round(cssWidth * ratio) || canvas.height !== Math.round(cssHeight * ratio)) {
    canvas.width = Math.round(cssWidth * ratio)
    canvas.height = Math.round(cssHeight * ratio)
  }
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
  ctx.clearRect(0, 0, cssWidth, cssHeight)
  ctx.font = '10px "Noto Sans SC", sans-serif'

  const left = 38
  const right = cssWidth - 40
  const top = 8
  const bottom = cssHeight - 18
  const { preset, samples } = input
  const hours = preset.duration
  const qStep = niceStep(preset.peak * 1.1, 4)
  const qMax = qStep * Math.ceil((preset.peak * 1.1) / qStep)
  const x = (hour: number) => left + ((right - left) * hour) / hours
  const yQ = (q: number) => bottom - ((bottom - top) * q) / qMax
  const yZ = (z: number) =>
    bottom - ((bottom - top) * (z - input.levelMin)) / Math.max(input.levelMax - input.levelMin, 1)

  // Grid and axes.
  ctx.lineWidth = 1
  ctx.strokeStyle = GRID
  ctx.fillStyle = TEXT
  ctx.textAlign = 'right'
  ctx.textBaseline = 'middle'
  for (let q = 0; q <= qMax + 1e-6; q += qStep) {
    ctx.beginPath()
    ctx.moveTo(left, yQ(q))
    ctx.lineTo(right, yQ(q))
    ctx.stroke()
    ctx.fillText(`${q}`, left - 4, yQ(q))
  }
  const zStep = niceStep(input.levelMax - input.levelMin, 4)
  ctx.textAlign = 'left'
  ctx.fillStyle = LEVEL
  for (let z = Math.ceil(input.levelMin / zStep) * zStep; z <= input.levelMax + 1e-6; z += zStep) {
    ctx.fillText(`${z}`, right + 4, yZ(z))
  }
  ctx.fillStyle = TEXT
  ctx.textAlign = 'center'
  ctx.textBaseline = 'top'
  const tStep = niceStep(hours, 6)
  for (let t = 0; t <= hours + 1e-6; t += tStep) ctx.fillText(`${t}h`, x(t), bottom + 4)

  // Characteristic levels.
  ctx.setLineDash([4, 3])
  ctx.textAlign = 'right'
  ctx.textBaseline = 'bottom'
  for (const mark of input.marks) {
    if (mark.level < input.levelMin || mark.level > input.levelMax) continue
    ctx.strokeStyle = mark.color
    ctx.globalAlpha = 0.7
    ctx.beginPath()
    ctx.moveTo(left, yZ(mark.level))
    ctx.lineTo(right, yZ(mark.level))
    ctx.stroke()
    ctx.fillStyle = mark.color
    ctx.fillText(mark.label, right - 2, yZ(mark.level) - 1)
  }
  ctx.globalAlpha = 1
  ctx.setLineDash([])

  // The inflow still to come.
  ctx.strokeStyle = INFLOW
  ctx.globalAlpha = 0.3
  ctx.beginPath()
  for (let i = 0; i <= 200; i++) {
    const t = (hours * i) / 200
    if (i === 0) ctx.moveTo(x(t), yQ(inflowAt(preset, t)))
    else ctx.lineTo(x(t), yQ(inflowAt(preset, t)))
  }
  ctx.stroke()
  ctx.globalAlpha = 1

  const line = (color: string, width: number, y: (s: RoutingSample) => number) => {
    if (samples.length < 2) return
    ctx.strokeStyle = color
    ctx.lineWidth = width
    ctx.beginPath()
    samples.forEach((s, i) => (i === 0 ? ctx.moveTo(x(s.hour), y(s)) : ctx.lineTo(x(s.hour), y(s))))
    ctx.stroke()
  }
  line(INFLOW, 1.6, (s) => yQ(s.inflow))
  line(OUTFLOW, 1.6, (s) => yQ(s.outflow))
  line(LEVEL, 1.6, (s) => yZ(s.level))
  ctx.lineWidth = 1

  // Now.
  if (input.hour > 0) {
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.5)'
    ctx.beginPath()
    ctx.moveTo(x(input.hour), top)
    ctx.lineTo(x(input.hour), bottom)
    ctx.stroke()
  }
}

export const ROUTING_CHART_COLORS = { inflow: INFLOW, outflow: OUTFLOW, level: LEVEL }
