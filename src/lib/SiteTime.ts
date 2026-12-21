/**
 * Where the scene stands and how clock times map to instants there.
 *
 * The site keeps China Standard Time (UTC+8) all year, so an instant is built
 * in UTC from the site's local calendar day and clock hour. That keeps the sun
 * on the site's own clock whatever time zone the viewer's machine is in.
 */

export const SITE_LONGITUDE = 102.2
export const SITE_LATITUDE = 28.5
export const SITE_ALTITUDE = 2000
export const SITE_UTC_OFFSET_HOURS = 8

/** Clock hour the scene opens at, and the hour the night switch returns to. */
export const DEFAULT_TIME_OF_DAY = 13

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
}

export function daysInYear(year: number): number {
  return isLeapYear(year) ? 366 : 365
}

/** Day of year in the calendar's own local days, 1 = January 1. */
export function dayOfYear(date: Date): number {
  const start = Date.UTC(date.getFullYear(), 0, 1)
  const current = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate())
  return Math.round((current - start) / 86400000) + 1
}

/**
 * The instant at the site for a clock hour on a given day of the year.
 * Hours may carry minutes as a fraction (13.5 = 13:30).
 */
export function siteDate(year: number, day: number, hours: number): Date {
  const wholeHours = Math.floor(hours)
  const minutes = Math.round((hours - wholeHours) * 60)
  return new Date(Date.UTC(year, 0, Math.round(day), wholeHours - SITE_UTC_OFFSET_HOURS, minutes, 0, 0))
}
