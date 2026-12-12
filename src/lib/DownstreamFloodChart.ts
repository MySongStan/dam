/**
 * The rise of the water over the river as the scene draws it, along the river
 * below the dam: a small 2D chart for the downstream flood panel.
 */

export const DOWNSTREAM_CHART_COLORS = {
  rise: '#e8a24a',
  fill: 'rgba(232, 162, 74, 0.28)',
  grid: 'rgba(255, 255, 255, 0.12)',
  axis: 'rgba(245, 247, 250, 0.65)'
}

export interface DownstreamChartData {
  /** Metres along the river of each section. */
  chainages: ArrayLike<number>
  /** Rise of the water at each section, metres. */
  rises: ArrayLike<number>
}

function niceStep(span: number, ticks: number): number {
  const raw = span / Math.max(ticks, 1)
  const power = Math.pow(10, Math.floor(Math.log10(raw)))
  const scaled = raw / power
  return (scaled <= 1 ? 1 : scaled <= 2 ? 2 : scaled <= 5 ? 5 : 10) * power
}

export function drawDownstreamChart(canvas: HTMLCanvasElement, data: DownstreamChartData) {
  const ratio = window.devicePixelRatio || 1
  const cssWidth = canvas.clientWidth || 260
  const cssHeight = canvas.clientHeight || 96
  if (canvas.width !== Math.round(cssWidth * ratio) || canvas.height !== Math.round(cssHeight * ratio)) {
    canvas.width = Math.round(cssWidth * ratio)
    canvas.height = Math.round(cssHeight * ratio)
  }
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
  ctx.clearRect(0, 0, cssWidth, cssHeight)
  const count = data.chainages.length
  if (count < 2) return

  const left = 30
  const right = 8
  const top = 8
  const bottom = 18
  const plotW = cssWidth - left - right
  const plotH = cssHeight - top - bottom
  const length = data.chainages[count - 1]
  let peak = 0
  for (let i = 0; i < count; i++) peak = Math.max(peak, data.rises[i])
  const yStep = niceStep(Math.max(peak, 1), 3)
  const yMax = Math.max(Math.ceil(peak / yStep) * yStep, yStep)
  const xOf = (chainage: number) => left + (chainage / length) * plotW
  const yOf = (rise: number) => top + plotH * (1 - Math.max(rise, 0) / yMax)

  ctx.font = '10px "Noto Sans SC", sans-serif'
  ctx.lineWidth = 1
  ctx.strokeStyle = DOWNSTREAM_CHART_COLORS.grid
  ctx.fillStyle = DOWNSTREAM_CHART_COLORS.axis
  ctx.textAlign = 'right'
  ctx.textBaseline = 'middle'
  for (let v = 0; v <= yMax + 1e-6; v += yStep) {
    const y = Math.round(yOf(v)) + 0.5
    ctx.beginPath()
    ctx.moveTo(left, y)
    ctx.lineTo(left + plotW, y)
    ctx.stroke()
    ctx.fillText(`${v % 1 === 0 ? v.toFixed(0) : v.toFixed(1)}`, left - 4, y)
  }
  ctx.textAlign = 'center'
  ctx.textBaseline = 'top'
  const xStep = niceStep(length / 1000, 4)
  for (let km = 0; km <= length / 1000 + 1e-6; km += xStep) {
    ctx.fillText(`${km}`, xOf(km * 1000), top + plotH + 4)
  }
  ctx.textAlign = 'left'
  ctx.fillText('km', left + plotW - 12, top + plotH + 4)
  ctx.textBaseline = 'top'
  ctx.fillText('m', 2, top - 6)

  ctx.beginPath()
  ctx.moveTo(xOf(data.chainages[0]), yOf(0))
  for (let i = 0; i < count; i++) ctx.lineTo(xOf(data.chainages[i]), yOf(data.rises[i]))
  ctx.lineTo(xOf(data.chainages[count - 1]), yOf(0))
  ctx.closePath()
  ctx.fillStyle = DOWNSTREAM_CHART_COLORS.fill
  ctx.fill()
  ctx.beginPath()
  for (let i = 0; i < count; i++) {
    const x = xOf(data.chainages[i])
    const y = yOf(data.rises[i])
    if (i === 0) ctx.moveTo(x, y)
    else ctx.lineTo(x, y)
  }
  ctx.strokeStyle = DOWNSTREAM_CHART_COLORS.rise
  ctx.lineWidth = 1.5
  ctx.stroke()
}
