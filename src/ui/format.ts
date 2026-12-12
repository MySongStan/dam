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

/** Hours 0..24 as HH:MM. */
export function clock(hour: number): string {
  const minutes = Math.round((((hour % 24) + 24) % 24) * 60) % 1440
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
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
