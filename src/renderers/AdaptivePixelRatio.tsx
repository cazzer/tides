import { useEffect, useRef, useSyncExternalStore } from 'react'
import { addAfterEffect, addEffect, useThree, type RootState } from '@react-three/fiber'
import {
  createPacedDprState,
  pacedDprDefaults,
  pacedDprSettled,
  pacedStartDpr,
  parsePacedDprConfig,
  stepPacedDpr,
  viewKindOf,
  type PacedDprChange,
  type PacedDprConfig,
  type PacedDprSample,
  type PacedDprState,
} from '../paced-dpr'
import { idleCapHeld, reportDprSettled } from '../idle-driver'
import { isLowQuality } from '../quality'
import { useStore } from '../store'

declare global {
  interface Window {
    /** The paced controller's config, live state and change log, when the URL has ?dprctl= (tides-0oi.13). */
    __dprctl?: {
      config: PacedDprConfig
      mode: DprControllerMode
      state: PacedDprState | null
      changes: PacedDprChange[]
    }
  }
}

type GetRoot = () => RootState

// The ratio AdaptivePixelRatio last set, for the root Canvas's dpr prop;
// undefined until the first change keeps R3F's default [1, 2].
let published: number | undefined
const listeners = new Set<() => void>()

function publish(dpr: number) {
  published = dpr
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

/** The root Canvas's dpr prop: mirrors what AdaptivePixelRatio set. */
export function usePixelRatio(): number | undefined {
  return useSyncExternalStore(subscribe, () => published)
}

export type DprControllerMode = 'paced' | 'fixed'

/**
 * Which controller sets the ratio: ?dprctl=off or fixed:x pins it;
 * otherwise both tiers pace by rAF interval (paced-dpr.ts).
 */
export function dprControllerMode(config: PacedDprConfig | null): DprControllerMode {
  return config && (config.off || config.fixed != null) ? 'fixed' : 'paced'
}

/**
 * Lowers the canvas's pixel ratio while frames miss the display's pace and
 * raises it back when they fit (paced-dpr.ts): flight and close zoom are
 * fill-bound, while the system view costs 1.3 ms at 2x on an M4 Pro and
 * keeps full resolution. Each tier has its own ceilings and floor
 * (pacedDprDefaults), and ?dprctl=off|fixed:x pins the ratio
 * (dprControllerMode). Mount once in the root Canvas, outside the Views.
 *
 * A new ratio is applied only in the before-effect, ahead of the frame's
 * draws: setDpr resizes the drawing buffer through gl.setSize, which clears
 * the canvas, so a resize after the frame rendered would show a blank frame.
 * The root Canvas's dpr prop must mirror it (usePixelRatio): <Canvas>'s layout
 * effect calls root.configure() on every render, which would put a bare
 * setDpr back to [1, 2].
 */
export function AdaptivePixelRatio({ sceneReady }: { sceneReady: boolean }): null {
  const get = useThree((s) => s.get)
  const ready = useRef(sceneReady)
  useEffect(() => {
    ready.current = sceneReady
  }, [sceneReady])
  useEffect(() => {
    const low = isLowQuality()
    const defaults = pacedDprDefaults(low)
    const config = parsePacedDprConfig(window.location.search, undefined, defaults)
    const mode = dprControllerMode(config)
    window.__dprctl = config ? { config, mode, state: null, changes: [] } : undefined
    // The high tier judges no frame of the load (compiles, uploads, the
    // opening): their misses took 2x to 1.25 before anything showed.
    if (mode === 'paced') return runPaced(get, config ?? defaults, low ? undefined : () => ready.current)
    return config?.fixed != null ? runFixed(get, config.fixed) : undefined
  }, [get])
  return null
}

/** Applies the ratio in a before-effect, ahead of the frame's draws (setDpr clears the canvas). */
function applyDpr(get: GetRoot, dpr: number) {
  publish(dpr)
  get().setDpr(dpr)
}

function runFixed(get: GetRoot, dpr: number): () => void {
  const unsubscribe = addEffect(() => {
    if (get().viewport.dpr !== dpr) applyDpr(get, dpr)
    unsubscribe()
  })
  return unsubscribe
}

/**
 * The controller: each frame's rAF interval and the CPU time of
 * the frame before it (from the global before-effect to the after-effect,
 * around every root's and View's useFrame and draws) go to stepPacedDpr,
 * once `started` says so: no frame before that is judged, and the first
 * one after starts the intervals afresh.
 */
export function runPaced(get: GetRoot, config: PacedDprConfig, started: () => boolean = () => true): () => void {
  // At the highest ceiling: the first frame's view snaps it under its own (on the low tier, the system view at the display's ratio).
  const state = createPacedDprState(window.devicePixelRatio, pacedStartDpr(window.devicePixelRatio, config), config)
  const debug = window.__dprctl
  if (debug) debug.state = state
  let pending: number | null = null
  let lastAt: number | null = null
  let cpuStart = 0
  let lastCpuMs = 0
  // One sample object, refilled each frame.
  const sample: PacedDprSample = { at: 0, intervalMs: 0, cpuMs: 0, lagMs: 0, kind: 'system', nativeDpr: 1, capped: false }

  const unsubscribeBefore = addEffect((timestamp) => {
    const startedAt = performance.now()
    if (!started()) return
    if (lastAt != null) {
      const before = state.last
      sample.at = timestamp
      sample.intervalMs = timestamp - lastAt
      sample.cpuMs = lastCpuMs
      // Main-thread work between the frame's start and its effects (other
      // rAF callbacks, a long task, GC) stretches the interval like CPU time.
      sample.lagMs = Math.max(0, startedAt - timestamp)
      sample.kind = viewKindOf(useStore.getState())
      sample.nativeDpr = window.devicePixelRatio
      // The idle cap's 30 Hz isn't a missed frame: paused while it holds (tides-0oi.31).
      sample.capped = idleCapHeld()
      stepPacedDpr(state, sample, config)
      reportDprSettled(pacedDprSettled(state, config))
      // Every change, and the events that keep the ratio ('capped').
      if (state.last !== before && state.last) {
        debug?.changes.push(state.last)
        if (import.meta.env.DEV) {
          const { from, to, reason, p50, p95, misses, n } = state.last
          const stats = p95 == null ? '' : ` (n ${n}, p50 ${p50?.toFixed(1)}, p95 ${p95.toFixed(1)} ms, ${misses} misses)`
          console.info(`[render] dpr ${from} -> ${to} ${reason}${stats}`)
        }
      }
      if (state.dpr !== get().viewport.dpr) pending = state.dpr
    }
    lastAt = timestamp
    if (pending != null) {
      applyDpr(get, pending)
      pending = null
    }
    cpuStart = startedAt
  })
  const unsubscribeAfter = addAfterEffect(() => {
    lastCpuMs = performance.now() - cpuStart
  })
  // Climbing until it says otherwise: the idle cap waits (tides-0oi.31).
  reportDprSettled(false)
  return () => {
    unsubscribeBefore()
    unsubscribeAfter()
    reportDprSettled(true)
  }
}
