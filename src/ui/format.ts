/** Numbers as the interface shows them; "—" for what is not known. */

export const DASH = '—'

export function fixed(value: number | null | undefined, digits = 0): string {
  if (value == null || !Number.isFinite(value)) return DASH
  const text = value.toFixed(digits)
  // No "-0.00".
  return Number(text) === 0 ? (0).toFixed(digits) : text
}

/** A whole number with thin thousands separation left out on purpose: figures here stay under 10 000. */
export function whole(value: number | null | undefined): string {
  return fixed(value, 0)
}

/** Hours 0..24 as HH:MM; the end of the day reads 24:00 rather than 00:00. */
export function clock(hour: number): string {
  if (hour >= 24) return '24:00'
  const minutes = Math.round((((hour % 24) + 24) % 24) * 60)
  if (minutes >= 1440) return '24:00'
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
}

/** Where in the day a clock hour falls, as a short label. */
export function hourPeriod(hour: number): string {
  const h = ((hour % 24) + 24) % 24
  if (h < 5) return '深夜'
  if (h < 7) return '拂晓'
  if (h < 9) return '清晨'
  if (h < 11) return '上午'
  if (h < 13) return '正午'
  if (h < 17) return '午后'
  if (h < 19) return '傍晚'
  if (h < 21) return '入夜'
  return '夜间'
}

/** Day of the year (1 = 1 January) as "M月D日". */
export function monthDay(year: number, day: number): string {
  const date = new Date(year, 0, Math.max(1, Math.round(day)))
  return `${date.getMonth() + 1}月${date.getDate()}日`
}

const MOON_NAMES: Array<[number, string]> = [
  [0.03, '新月'],
  [0.22, '蛾眉月'],
  [0.28, '上弦月'],
  [0.47, '盈凸月'],
  [0.53, '满月'],
  [0.72, '亏凸月'],
  [0.78, '下弦月'],
  [0.97, '残月'],
  [1.01, '新月']
]

/** 0 new moon, 0.5 full, 1 new again. */
export function moonName(phase: number): string {
  const p = ((phase % 1) + 1) % 1
  return (MOON_NAMES.find(([limit]) => p < limit) ?? MOON_NAMES[0])[1]
}
