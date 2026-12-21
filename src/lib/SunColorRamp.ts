/**
 * Approximate colour of the sunlight through a day at the site, for the time
 * band in the scene settings: deep night blue and twilight purple, orange-red
 * sunrise, warm white around midday, golden afternoon, orange-red sunset.
 *
 * The colour follows the sun's height above the horizon for the selected day,
 * computed from the site's latitude/longitude and its UTC+8 clock, so the band
 * shows the season's own sunrise and sunset.
 */
import { SITE_LATITUDE, SITE_LONGITUDE, SITE_UTC_OFFSET_HOURS } from './SiteTime'

const DEG = Math.PI / 180

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

/**
 * Height of the sun above the horizon in degrees at the site for a local clock
 * hour (0..24) on a day of the year. Spencer's solar position formulas.
 */
export function solarElevationDeg(hour: number, year: number, dayOfYear: number): number {
  // Fractional year, in radians, at the instant of the given clock hour.
  const gamma = ((2 * Math.PI) / 365) * (dayOfYear - 1 + (hour - 12) / 24)
  const declination =
    0.006918 -
    0.399912 * Math.cos(gamma) +
    0.070257 * Math.sin(gamma) -
    0.006758 * Math.cos(2 * gamma) +
    0.000907 * Math.sin(2 * gamma) -
    0.002697 * Math.cos(3 * gamma) +
    0.00148 * Math.sin(3 * gamma)
  // Equation of time, minutes.
  const eqTime =
    229.18 *
    (0.000075 +
      0.001868 * Math.cos(gamma) -
      0.032077 * Math.sin(gamma) -
      0.014615 * Math.cos(2 * gamma) -
      0.040849 * Math.sin(2 * gamma))
  // Local clock -> true solar time: the standard meridian of UTC+8 is 120°E.
  const standardMeridian = SITE_UTC_OFFSET_HOURS * 15
  const solarMinutes = hour * 60 + 4 * (SITE_LONGITUDE - standardMeridian) + eqTime
  const hourAngle = (solarMinutes / 4 - 180) * DEG
  const latitude = SITE_LATITUDE * DEG
  const sinElevation =
    Math.sin(latitude) * Math.sin(declination) + Math.cos(latitude) * Math.cos(declination) * Math.cos(hourAngle)
  return Math.asin(clamp(sinElevation, -1, 1)) / DEG
}

type Rgb = [number, number, number]

/** Sun colour keyed by elevation in degrees, from below the night to overhead. */
const SUN_COLORS: ReadonlyArray<{ elevation: number; rgb: Rgb }> = [
  { elevation: -90, rgb: [7, 11, 28] },
  { elevation: -18, rgb: [10, 16, 40] },
  { elevation: -10, rgb: [26, 28, 74] },
  { elevation: -5, rgb: [78, 45, 104] },
  { elevation: -1, rgb: [168, 70, 96] },
  { elevation: 2, rgb: [236, 102, 58] },
  { elevation: 6, rgb: [255, 148, 76] },
  { elevation: 14, rgb: [255, 192, 114] },
  { elevation: 25, rgb: [255, 224, 168] },
  { elevation: 40, rgb: [255, 245, 224] },
  { elevation: 65, rgb: [255, 252, 244] },
  { elevation: 90, rgb: [255, 255, 255] }
]

/** Colour of sunlight at a given sun elevation. */
export function sunColorAtElevation(elevation: number): Rgb {
  if (elevation <= SUN_COLORS[0].elevation) return SUN_COLORS[0].rgb
  for (let i = 1; i < SUN_COLORS.length; i += 1) {
    const next = SUN_COLORS[i]
    if (elevation > next.elevation) continue
    const prev = SUN_COLORS[i - 1]
    const t = (elevation - prev.elevation) / (next.elevation - prev.elevation)
    return [
      Math.round(prev.rgb[0] + (next.rgb[0] - prev.rgb[0]) * t),
      Math.round(prev.rgb[1] + (next.rgb[1] - prev.rgb[1]) * t),
      Math.round(prev.rgb[2] + (next.rgb[2] - prev.rgb[2]) * t)
    ]
  }
  return SUN_COLORS[SUN_COLORS.length - 1].rgb
}

/**
 * A CSS linear-gradient across the day, coloured by the sun's light at each
 * hour for `dayOfYear` of `year`.
 */
export function timeBandGradient(
  year: number,
  dayOfYear: number,
  min = 0,
  max = 24,
  steps = 96
): string {
  const stops: string[] = []
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps
    const hour = min + (max - min) * t
    const elevation = solarElevationDeg(hour, year, dayOfYear)
    const [r, g, b] = sunColorAtElevation(elevation)
    stops.push(`rgb(${r} ${g} ${b}) ${(t * 100).toFixed(2)}%`)
  }
  return `linear-gradient(to right, ${stops.join(', ')})`
}
