/**
 * Picks the renderer's pixel ratio from measured frame times, like a game
 * engine's dynamic resolution. On a high-density display the drawing buffer at
 * the display's own ratio has four times the pixels of ratio 1, and most of a
 * frame here is per-pixel work, so a fixed ratio is either soft on fast
 * machines or slow on the rest.
 *
 * The ratio moves between a few fixed levels, never continuously: each change
 * reallocates every render target.
 */

export interface AdaptiveResolutionHandle {
  /** The pixel ratio currently chosen. */
  readonly ratio: number
  /**
   * Feed one frame's duration in milliseconds. Returns the new pixel ratio when
   * it should change, otherwise null.
   */
  sample: (frameMs: number, nowMs: number) => number | null
}

/** Levels below the display's own ratio. */
const LOWER_LEVELS = [1.5, 1.25, 1]
/** The first level tried: sharp enough with FXAA, 44% fewer pixels than ratio 2. */
const START_RATIO = 1.5
/** Frames per decision. The median of a window ignores single hitches. */
const WINDOW_FRAMES = 40
/** Frames ignored after a change, while targets are reallocated. */
const SETTLE_FRAMES = 12
/** Above this median the level is too expensive: about 42 fps. */
const SLOW_MS = 24
/** Below this median there is room to try the next sharper level: about 57 fps. */
const FAST_MS = 17.5
/** Consecutive fast windows needed before going sharper. */
const FAST_WINDOWS = 3
/** A frame this long is a stall (loading, hidden tab), not a measurement. */
const STALL_MS = 250
/** After a level proved too expensive it is not retried for this long, doubling each time. */
const RETRY_MS = 20_000
const RETRY_MAX_MS = 300_000

export function createAdaptiveResolution(displayRatio: number): AdaptiveResolutionHandle {
  const top = Math.max(displayRatio, 1)
  const levels = [top, ...LOWER_LEVELS.filter((level) => level < top)]
  let index = Math.max(
    levels.findIndex((level) => level <= START_RATIO),
    0
  )
  const blockedUntil = levels.map(() => 0)
  const retryDelay = levels.map(() => RETRY_MS)
  const samples: number[] = []
  let settle = 0
  let fastWindows = 0

  const change = (next: number) => {
    index = next
    samples.length = 0
    settle = SETTLE_FRAMES
    fastWindows = 0
    return levels[index]
  }

  return {
    get ratio() {
      return levels[index]
    },
    sample(frameMs, nowMs) {
      if (levels.length < 2) return null
      if (frameMs > STALL_MS) {
        samples.length = 0
        return null
      }
      if (settle > 0) {
        settle--
        return null
      }
      samples.push(frameMs)
      if (samples.length < WINDOW_FRAMES) return null
      samples.sort((a, b) => a - b)
      const median = samples[samples.length >> 1]
      samples.length = 0

      if (median > SLOW_MS) {
        fastWindows = 0
        if (index === levels.length - 1) return null
        blockedUntil[index] = nowMs + retryDelay[index]
        retryDelay[index] = Math.min(retryDelay[index] * 2, RETRY_MAX_MS)
        return change(index + 1)
      }
      if (median < FAST_MS && index > 0 && nowMs >= blockedUntil[index - 1]) {
        if (++fastWindows >= FAST_WINDOWS) return change(index - 1)
        return null
      }
      fastWindows = 0
      return null
    }
  }
}
