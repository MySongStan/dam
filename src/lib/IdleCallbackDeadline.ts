/**
 * Gives idle callbacks a deadline. Import before the atmosphere library: it
 * keeps whichever `requestIdleCallback` it finds when it loads.
 *
 * The atmosphere precomputes its lookup tables in four steps, each one waiting
 * for an idle callback that has no timeout. While the scene renders
 * back-to-back frames the page may never be idle, the later steps never run,
 * and the sky stays black with nothing reflected in the water. The stall of
 * the high-definition texture upload used to be the pause that let them
 * through; with that stall gone they need a deadline of their own.
 */
const IDLE_DEADLINE_MS = 300

if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
  const whenIdle = window.requestIdleCallback.bind(window)
  window.requestIdleCallback = (callback, options) =>
    whenIdle(callback, { timeout: IDLE_DEADLINE_MS, ...options })
}

export {}
