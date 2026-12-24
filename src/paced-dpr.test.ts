import { describe, expect, it, vi } from 'vitest'
import {
  createPacedDprState,
  DEFAULT_PACED_DPR_CONFIG,
  HIGH_TIER_PACED_DPR_CONFIG,
  pacedDprDefaults,
  pacedDprSettled,
  pacedStartDpr,
  parsePacedDprConfig,
  stepPacedDpr,
  viewKindOf,
  type PacedDprChange,
  type PacedDprConfig,
  type PacedDprState,
  type ViewKind,
} from './paced-dpr'
import { dprControllerMode } from './renderers/AdaptivePixelRatio'
import { isIdle, type IdleInput } from './idle-rate'

const VSYNC = 1000 / 60

interface Run {
  /** Seconds to run. */
  s: number
  kind?: ViewKind
  native?: number
  /** The display's vsync at a time. */
  vsync?: (at: number) => number
  /** The GPU time at a ratio; the interval is the longest of GPU, CPU and lag, rounded up to whole vsyncs. */
  gpu?: (dpr: number, at: number) => number
  /** The frame's CPU time between the effects (timed). */
  cpu?: (at: number) => number
  /** Main-thread work before the frame's effects start (timed as lag; Chrome: it stretches the next interval). */
  lag?: (at: number) => number
  /** Main-thread work nothing times (a GC pause the lag misses). */
  hitch?: (at: number) => number
  config?: PacedDprConfig
}

/** Drives the controller frame by frame from `clock.at`, logging every change. */
function sim(state: PacedDprState, clock: { at: number }, log: PacedDprChange[], run: Run) {
  const { kind = 'system', native = 3, vsync = () => VSYNC, gpu = () => 5, cpu = () => 4, lag = () => 0.5, hitch = () => 0 } = run
  const config = run.config ?? DEFAULT_PACED_DPR_CONFIG
  const end = clock.at + run.s * 1000
  let lastCpu = cpu(clock.at)
  let lastLag = 0.5
  while (clock.at < end) {
    const v = vsync(clock.at)
    // The previous frame started lastLag late and ran lastCpu: this interval is the longer of that and the GPU.
    const busy = Math.max(gpu(state.dpr, clock.at), lastCpu + lastLag + hitch(clock.at))
    const intervalMs = Math.max(1, Math.ceil(busy / v - 1e-9)) * v
    clock.at += intervalMs
    const lagMs = lag(clock.at)
    const before = state.last
    stepPacedDpr(state, { at: clock.at, intervalMs, cpuMs: lastCpu, lagMs, kind, nativeDpr: native }, config)
    if (state.last !== before && state.last) log.push(state.last)
    lastCpu = cpu(clock.at)
    lastLag = lagMs
  }
}

function setup(native = 3, start = 2) {
  return { state: createPacedDprState(native, start), clock: { at: 1000 }, log: [] as PacedDprChange[] }
}

/** Every nth call true: a periodic event at about 60/n per second. */
function every(n: number) {
  let i = 0
  return () => ++i % n === 0
}

describe('paced dpr', () => {
  it('climbs 2 -> 3 a step at a time in the system view while frames hold the budget', () => {
    const { state, clock, log } = setup()
    sim(state, clock, log, { s: 40 })
    expect(state.dpr).toBe(3)
    expect(log.map((c) => [c.to, c.reason])).toEqual([
      [2.25, 'raise'],
      [2.5, 'raise'],
      [2.75, 'raise'],
      [3, 'raise'],
    ])
    // Each step waits the settle, a full window and the dwell.
    for (let i = 1; i < log.length; i++) expect(log[i].at - log[i - 1].at).toBeGreaterThanOrEqual(4000 + 750)
  })

  it('stays under the display ratio', () => {
    const { state, clock, log } = setup(2.5, 2)
    sim(state, clock, log, { s: 60, native: 2.5 })
    expect(state.dpr).toBe(2.5)
  })

  it.each<ViewKind>(['close', 'ship', 'demo'])('never raises over 2 in the %s view', (kind) => {
    const { state, clock, log } = setup()
    sim(state, clock, log, { s: 60, kind })
    expect(state.dpr).toBe(2)
    expect(log).toEqual([])
  })

  it('drops fast on sustained 30 fps, a level at a time, down to the floor', () => {
    const { state, clock, log } = setup()
    // Fill-bound: 28 ms at 2, 21 at 1.75, 16 at 1.5.
    sim(state, clock, log, { s: 20, kind: 'close', gpu: (dpr) => 28 * (dpr / 2) ** 2 })
    expect(log.slice(0, 2).map((c) => [c.to, c.reason])).toEqual([
      [1.75, 'fast'],
      [1.5, 'fast'],
    ])
    // Raises back to 1.75 bounce.
    expect(log.slice(2).filter((c) => c.to === 1.5).every((c) => c.bounced)).toBe(true)
    // 20 intervals of 33 ms, not a 60-sample window.
    expect(log[0].at - 1000).toBeLessThan(1000)
    expect(log[1].at - log[0].at).toBeLessThan(750 + 1000)
    expect(log[0].p50).toBeCloseTo(2 * VSYNC)
    expect(log[log.length - 1].to).toBe(log[log.length - 1].reason === 'raise' ? 1.75 : 1.5)
  })

  it('drops on a full window when only some frames miss', () => {
    const { state, clock, log } = setup()
    const miss = every(10)
    sim(state, clock, log, { s: 4, kind: 'close', gpu: () => (miss() ? 20 : 5) })
    expect(log[0]).toMatchObject({ from: 2, to: 1.75, reason: 'drop' })
  })

  it('climbs back to the ceiling once frames fit again', () => {
    const { state, clock, log } = setup()
    const heavyUntil = 1000 + 6000
    sim(state, clock, log, { s: 30, kind: 'close', gpu: (dpr, at) => (at < heavyUntil ? 28 * (dpr / 2) ** 2 : 5) })
    expect(log.map((c) => c.to)).toEqual([1.75, 1.5, 1.75, 2])
    expect(state.dpr).toBe(2)
  })

  it('doubles the dwell each time a raise into a 3-vsync level bounces, however slow the frames', () => {
    const { state, clock, log } = setup(3, 2.25)
    // 2.25 fits 60 fps; 2.5 runs at 20 fps.
    sim(state, clock, log, { s: 120, gpu: (dpr) => (dpr >= 2.5 ? 38 : 12) })
    const drops = log.filter((c) => c.from > c.to)
    expect(drops.length).toBeGreaterThanOrEqual(3)
    expect(drops.every((c) => c.bounced && c.to === 2.25)).toBe(true)
    expect(drops.map((c) => c.dwellMs).slice(0, 4)).toEqual([8000, 16000, 32000, 64000].slice(0, Math.min(4, drops.length)))
    // Four bounces at most in two minutes, not one every ~10 s.
    expect(drops.length).toBeLessThanOrEqual(4)
  })

  it('does not count a drop after a gap as the raise bouncing', () => {
    const { state, clock, log } = setup(3, 2.75)
    sim(state, clock, log, { s: 6 })
    expect(state.dpr).toBe(3)
    // Hidden right after the raise, then heavy at 3 when it comes back.
    clock.at += 5000
    stepPacedDpr(state, { at: clock.at, intervalMs: 5000, cpuMs: 4, lagMs: 0.5, kind: 'system', nativeDpr: 3 })
    sim(state, clock, log, { s: 4, gpu: (dpr) => (dpr >= 3 ? 20 : 5) })
    expect(log[1]).toMatchObject({ from: 3, to: 2.75, bounced: false, dwellMs: 4000 })
  })

  it('does not count a drop as a bounce when the raised level ran heldMs without a decision', () => {
    const { state, clock, log } = setup(3, 2.75)
    sim(state, clock, log, { s: 6 })
    expect(state.dpr).toBe(3)
    // 15 s all CPU-bound (no decision, no probe), then heavy at 3.
    const config = { ...DEFAULT_PACED_DPR_CONFIG, cpuProbeMs: 600000 }
    sim(state, clock, log, { s: 15, cpu: () => 20, config })
    sim(state, clock, log, { s: 4, gpu: (dpr) => (dpr >= 3 ? 20 : 5), config })
    expect(log[1]).toMatchObject({ from: 3, to: 2.75, reason: 'held', bounced: false, dwellMs: 4000 })
  })

  it('caps the doubled dwell', () => {
    const { state, clock, log } = setup(3, 2.25)
    const config = { ...DEFAULT_PACED_DPR_CONFIG, raiseDwellMs: 1000, dwellCapMs: 4000 }
    sim(state, clock, log, { s: 120, config, gpu: (dpr) => (dpr >= 2.5 ? 20 : 8) })
    expect(Math.max(...log.map((c) => c.dwellMs))).toBe(4000)
  })

  it('reads a drop under creeping CPU time as heat and waits a minute to raise again', () => {
    const { state, clock, log } = setup(3, 3)
    // Fine at 3; from 20 s the CPU slows (4 -> 8 ms over 30 s), and from 50 s frames miss at 3.
    const t = (at: number) => (at - 1000) / 1000
    sim(state, clock, log, {
      s: 150,
      cpu: (at) => 4 + 4 * Math.min(1, Math.max(0, (t(at) - 20) / 30)),
      gpu: (dpr, at) => (t(at) > 50 && dpr >= 3 ? 20 : 8),
    })
    expect(log[0]).toMatchObject({ from: 3, to: 2.75, reason: 'thermal' })
    const raise = log.find((c) => c.reason === 'raise')!
    expect(raise.at - log[0].at).toBeGreaterThanOrEqual(60000)
  })

  it('labels a load step at a long-held level as held, at the base dwell, with no hold', () => {
    const { state, clock, log } = setup(3, 3)
    sim(state, clock, log, { s: 30, gpu: (dpr, at) => (at > 21000 && dpr >= 3 ? 20 : 8) })
    expect(log[0]).toMatchObject({ from: 3, to: 2.75, reason: 'held', dwellMs: 4000 })
    expect(state.holdLevel).toBeNull()
  })

  it('takes one hitch at a level that fit and held as a strike: no drop', () => {
    // 6 misses in 0.6 s (an upload, a GC) after 20 s at 2: the first slow window empties, the next is clean.
    const { state, clock, log } = setup()
    const miss = every(6)
    sim(state, clock, log, {
      s: 60,
      kind: 'close',
      gpu: (_, at) => (miss() && at > 21000 && at < 21600 ? 20 : 12),
    })
    expect(log).toEqual([])
    expect(state.dpr).toBe(2)
  })

  it('climbs back after a load step at a long-held level at the usual dwell, not a thermal hold', () => {
    // dprctl.cjs's fill quad on desktop: added at a long-held 3 (drops to 1.5-1.75), removed after 15 s.
    const { state, clock, log } = setup(3, 3)
    sim(state, clock, log, { s: 15, gpu: () => 5 })
    sim(state, clock, log, { s: 15, gpu: (dpr) => 48 * (dpr / 3) ** 2 })
    expect(log[0]).toMatchObject({ from: 3 })
    expect(log.some((c) => c.reason === 'thermal')).toBe(false)
    expect(state.dpr).toBeLessThanOrEqual(1.75)
    const removedAt = clock.at
    sim(state, clock, log, { s: 80, gpu: () => 5 })
    const top = log.find((c) => c.reason === 'raise' && c.to === 3)!
    // Six raises at most at the dwell a bounce during the quad may have left (8 s), not a minute's hold.
    expect(top.at - removedAt).toBeLessThan(6 * (8000 + 2000))
    expect(state.dpr).toBe(3)
  })

  it('ignores misses after CPU-bound frames: one probe, restored, then a long hold', () => {
    const { state, clock, log } = setup()
    sim(state, clock, log, { s: 60, kind: 'close', gpu: () => 5, cpu: () => 20 })
    expect(log.map((c) => [c.from, c.to, c.reason])).toEqual([
      [2, 1.75, 'probe'],
      [1.75, 2, 'cpu'],
    ])
    expect(log[1].cpuShare).toBeGreaterThan(0.5)
    expect(log[1].cpuMedian).toBeCloseTo(20)
    expect(state.dpr).toBe(2)
  })

  it('keeps a probe drop when the "CPU" time scales with pixels (GPU backpressure)', () => {
    const { state, clock, log } = setup()
    // The main thread blocks in WebGL calls for the GPU: 20 ms at 2, 15.3 at 1.75.
    sim(state, clock, log, { s: 180, kind: 'close', gpu: () => 5, cpu: () => 20 * (state.dpr / 2) ** 2 })
    expect(log[0]).toMatchObject({ from: 2, to: 1.75, reason: 'probe', bounced: false })
    expect(log.some((c) => c.reason === 'cpu')).toBe(false)
    // 1.75 fits, but the kept probe holds 2 off for a minute; the retry bounces and holds it off two.
    const raises = log.filter((c) => c.reason === 'raise')
    expect(raises.length).toBeLessThanOrEqual(2)
    expect(raises[0].at - log[0].at).toBeGreaterThanOrEqual(DEFAULT_PACED_DPR_CONFIG.thermalDwellMs)
    if (raises[1]) expect(raises[1].at - raises[0].at).toBeGreaterThanOrEqual(2 * DEFAULT_PACED_DPR_CONFIG.thermalDwellMs)
  })

  it('ignores stalls before the effects (lag) at ~3 a second, and still raises', () => {
    const { state, clock, log } = setup()
    const stall = every(20)
    sim(state, clock, log, { s: 40, lag: () => (stall() ? 25 : 0.5) })
    expect(log.every((c) => c.reason === 'raise')).toBe(true)
    expect(state.dpr).toBe(3)
  })

  it('lets an untimed hitch (GC) under once a window through: no drop, raises still happen', () => {
    const { state, clock, log } = setup()
    const hitch = every(100)
    sim(state, clock, log, { s: 40, hitch: () => (hitch() ? 25 : 0) })
    expect(log.every((c) => c.reason === 'raise')).toBe(true)
    expect(state.dpr).toBe(3)
  })

  it('holds (no raise) while most intervals are CPU-bound', () => {
    const { state, clock, log } = setup()
    let n = 0
    // 2 of 3 frames run long on the CPU; the rest hold the budget.
    sim(state, clock, log, { s: 30, cpu: () => (n++ % 3 ? 20 : 4) })
    expect(log.every((c) => c.reason === 'probe' || c.reason === 'cpu')).toBe(true)
    expect(state.dpr).toBe(2)
  })

  it('goes from 3 in the system view to 2 at close zoom in one step, and back', () => {
    const { state, clock, log } = setup(3, 3)
    sim(state, clock, log, { s: 5 })
    expect(state.dpr).toBe(3)
    sim(state, clock, log, { s: 5, kind: 'close' })
    expect(log).toEqual([expect.objectContaining({ from: 3, to: 2, reason: 'kind' })])
    sim(state, clock, log, { s: 5 })
    expect(state.dpr).toBe(3)
    expect(log[1]).toMatchObject({ from: 2, to: 3, reason: 'kind' })
  })

  it('restores and holds on a display capped at 30 Hz (iOS Low Power Mode), cheap frames', () => {
    const { state, clock, log } = setup()
    sim(state, clock, log, { s: 120, vsync: () => 2 * VSYNC, gpu: () => 3 })
    expect(log.map((c) => [c.to, c.reason])).toEqual([
      [1.75, 'fast'],
      [1.5, 'fast'],
      [2, 'capped'],
    ])
    expect(log[2].at - 1000).toBeLessThan(5000)
    expect(state.capped).toBe(true)
    // The cap lifts: frames fit again and it climbs.
    sim(state, clock, log, { s: 30 })
    expect(state.capped).toBe(false)
    expect(state.dpr).toBeGreaterThan(2)
  })

  it('keeps the floor when it shortened the frames (pixels were the limit)', () => {
    const { state, clock, log } = setup()
    // 50 ms at 2 (3 vsyncs), 33 at 1.5: still missing at the floor, but faster.
    sim(state, clock, log, { s: 20, kind: 'close', gpu: (dpr) => 45 * (dpr / 2) ** 2 })
    expect(log.map((c) => c.reason)).toEqual(['fast', 'fast'])
    expect(state.dpr).toBe(1.5)
  })

  it('rides out a view switch\'s heavy transition without a drop', () => {
    const { state, clock, log } = setup(3, 3)
    sim(state, clock, log, { s: 5 })
    const switchAt = clock.at
    // 1.3 s of 30 fps right after zooming in, then fine.
    sim(state, clock, log, { s: 15, kind: 'close', gpu: (_, at) => (at - switchAt < 1300 ? 20 : 5) })
    expect(log.map((c) => [c.to, c.reason])).toEqual([[2, 'kind']])
  })

  it('needs a full window for the first decision after a view switch', () => {
    const { state, clock, log } = setup(3, 3)
    sim(state, clock, log, { s: 5 })
    const switchAt = clock.at
    sim(state, clock, log, { s: 10, kind: 'close', gpu: (dpr) => 28 * (dpr / 2) ** 2 })
    expect(log[1]).toMatchObject({ to: 1.75, reason: 'drop', n: 60 })
    expect(log[1].at - switchAt).toBeGreaterThan(1500 + 60 * VSYNC)
  })

  it('clears a raise\'s probation on a view switch', () => {
    const { state, clock, log } = setup(3, 2.75)
    sim(state, clock, log, { s: 6 })
    expect(state.probation).toBe(true)
    sim(state, clock, log, { s: 0.2, kind: 'close' })
    expect(state.probation).toBe(false)
    sim(state, clock, log, { s: 6, kind: 'close', gpu: (dpr) => 28 * (dpr / 2) ** 2 })
    expect(log.find((c) => c.reason === 'drop' || c.reason === 'fast')).toMatchObject({ bounced: false })
  })

  it('raises past an untimed hitch a second only with raiseMaxMisses 2', () => {
    for (const [misses, climbs] of [
      [1, false],
      [2, true],
    ] as const) {
      const { state, clock, log } = setup()
      const hitch = every(60)
      const config = { ...DEFAULT_PACED_DPR_CONFIG, raiseMaxMisses: misses }
      sim(state, clock, log, { s: 30, config, hitch: () => (hitch() ? 25 : 0) })
      expect(log.some((c) => c.reason === 'raise')).toBe(climbs)
      expect(log.every((c) => c.reason === 'raise')).toBe(true)
    }
  })

  it('fast-drops only when more than half the latest intervals miss', () => {
    const state = createPacedDprState(3, 2)
    const config = { ...DEFAULT_PACED_DPR_CONFIG, settleMs: 0 }
    let at = 1000
    const step = (intervalMs: number) => {
      at += intervalMs
      stepPacedDpr(state, { at, intervalMs, cpuMs: 2, lagMs: 0, kind: 'close', nativeDpr: 3 }, config)
    }
    step(VSYNC)
    // 20 intervals over 500 ms, exactly half over the drop line.
    for (let i = 0; i < 10; i++) {
      step(2 * VSYNC)
      step(VSYNC)
    }
    expect(state.dpr).toBe(2)
    step(2 * VSYNC)
    step(2 * VSYNC)
    expect(state.dpr).toBe(1.75)
    expect(state.last?.reason).toBe('fast')
  })

  it('keeps the ring consistent at capacity', () => {
    const state = createPacedDprState(3, 2)
    // No probe: 9 in 10 intervals CPU-bound (25 ms of CPU in a 33 ms interval) grow the window to capacity.
    const config = { ...DEFAULT_PACED_DPR_CONFIG, cpuProbeMs: 600000 }
    let at = 1000
    for (let i = 0; i < 3000; i++) {
      const intervalMs = i % 10 < 9 ? 2 * VSYNC : VSYNC
      at += intervalMs
      stepPacedDpr(state, { at, intervalMs, cpuMs: i % 10 < 9 ? 25 : 3, lagMs: 0, kind: 'system', nativeDpr: 3 }, config)
    }
    expect(state.count).toBe(512)
    let kept = 0
    for (let k = 0; k < state.count; k++) if (!state.cpuBound[(state.head + k) % 512]) kept++
    expect(kept).toBe(state.kept)
    for (let k = 1; k < state.count; k++) {
      expect(state.times[(state.head + k) % 512]).toBeGreaterThan(state.times[(state.head + k - 1) % 512])
    }
  })

  it('holds its level when an adaptive display goes from 120 to 60 Hz', () => {
    const { state, clock, log } = setup(3, 3)
    sim(state, clock, log, { s: 120, vsync: (at) => (at < 4000 ? 1000 / 120 : VSYNC) })
    expect(log).toEqual([])
    expect(state.dpr).toBe(3)
  })

  it('judges a 120 Hz display against the 60 fps budget', () => {
    const { state, clock, log } = setup(3, 2)
    // Two 120 Hz vsyncs a frame is 60 fps: it climbs.
    sim(state, clock, log, { s: 40, vsync: () => 1000 / 120, gpu: () => 12 })
    expect(state.dpr).toBe(3)
    // Three (40 fps) is a miss.
    sim(state, clock, log, { s: 3, vsync: () => 1000 / 120, gpu: () => 20 })
    expect(state.dpr).toBeLessThan(3)
    // dprctl=targetHz:120 judges against 120.
    const s120 = setup(3, 2)
    sim(s120.state, s120.clock, s120.log, { s: 5, vsync: () => 1000 / 120, gpu: () => 12, config: { ...DEFAULT_PACED_DPR_CONFIG, targetHz: 120 } })
    expect(s120.log[0]).toMatchObject({ to: 1.75, reason: 'fast' })
  })

  it('empties the window across a gap (a hidden tab) and settles again', () => {
    const state = createPacedDprState(3, 2)
    const at = (i: number) => ({ at: i * VSYNC, intervalMs: VSYNC, cpuMs: 1, lagMs: 0, kind: 'system' as const, nativeDpr: 3 })
    for (let i = 0; i <= 70; i++) stepPacedDpr(state, at(i))
    expect(state.count).toBeGreaterThan(0)
    stepPacedDpr(state, { ...at(0), at: 5000, intervalMs: 3000 })
    expect(state.count).toBe(0)
    expect(state.goodSince).toBeNull()
    expect(state.levelSince).toBe(5000)
    stepPacedDpr(state, { ...at(0), at: 5000 + VSYNC })
    expect(state.count).toBe(0)
  })
})

describe('paced dpr on the S21 sweep\'s trace shapes (tides-0oi.38)', () => {
  const t = (at: number) => (at - 1000) / 1000
  /** Every other frame (by the clock): half the intervals in a burst. */
  const odd = (at: number) => Math.floor(at / VSYNC) % 2 === 1

  it('aurora-night under GPU backpressure: reaches its best ratio in seconds, and no CPU verdict undoes it', () => {
    // hold13: at 2 the intervals ran 66.7 ms with cpuMedian 8.6 and lagMedian 5 (cpuShare 0.9: CPU plus lag over
    // 0.75 budgets), 50 at 1.75. The probe's drop was restored as 'cpu' (CPU fell ~5%), costing ~15 s at 2.
    const { state, clock, log } = setup()
    sim(state, clock, log, { s: 30, kind: 'close', cpu: () => 8.6, lag: () => 5, gpu: (dpr) => 58 * (dpr / 2) ** 2 })
    expect(log.some((c) => c.reason === 'cpu' || c.reason === 'probe')).toBe(false)
    const best = log.findIndex((c) => c.to === 1.5)
    expect(best).toBeGreaterThan(0)
    expect(t(log[best].at)).toBeLessThan(5)
    expect(log.slice(best + 1)).toEqual([])
    expect(state.dpr).toBe(1.5)
  })

  it('keeps a probe drop that shortened the intervals though the CPU time barely fell (backpressure)', () => {
    // The main thread blocks half the interval in WebGL calls: CPU-bound by any measure, yet 1.75 runs at 50 ms
    // where 2 ran at 66.7, while the blocked time falls only 5%.
    const { state, clock, log } = setup()
    sim(state, clock, log, { s: 20, kind: 'close', cpu: () => (state.dpr >= 2 ? 30 : 28.5), lag: () => 5, gpu: (dpr) => 58 * (dpr / 2) ** 2 })
    expect(log[0]).toMatchObject({ from: 2, to: 1.75, reason: 'probe' })
    expect(log.some((c) => c.to === 2)).toBe(false)
    expect(t(log[0].at)).toBeLessThan(15)
  })

  it('earth-100km as the GPU throttles: steps down once per level, no 2 <-> 1.75 bounce', () => {
    // hold13: fine at 2 for 30 s, then bursts of misses at 2 (p95 33, 4-15 misses a window) while 1.75 held a
    // clean window; the raises back to 2 were undone within ~2-3 s, twice, before it settled at 1.5. Here 2
    // throttles at 30 s and 1.75 at 60 s: half the frames miss for 0.5 s of every 3 s.
    const { state, clock, log } = setup()
    const throttledAt = (dpr: number) => (dpr >= 2 ? 30 : dpr >= 1.75 ? 60 : Infinity)
    sim(state, clock, log, {
      s: 90,
      kind: 'close',
      gpu: (dpr, at) => (t(at) >= throttledAt(dpr) && t(at) % 3 < 0.5 && odd(at) ? 20 : 12),
    })
    expect(log.map((c) => [c.from, c.to, c.reason])).toEqual([
      [2, 1.75, 'thermal'],
      [1.75, 1.5, 'thermal'],
    ])
    expect(t(log[0].at)).toBeLessThan(34)
    expect(t(log[1].at)).toBeLessThan(64)
  })

  it('counts a drop seconds after a raise as a bounce, though the raise\'s first window held', () => {
    // hold13 round 2: the raise 1.75 -> 2 held its first window, then dropped 2.9 s after it, unbounced at the
    // base dwell, and raised again 5.8 s later.
    const { state, clock, log } = setup(3, 1.75)
    sim(state, clock, log, {
      s: 30,
      kind: 'close',
      gpu: (dpr, at) => (dpr >= 2 && at - ([...log].reverse().find((c) => c.reason === 'raise')?.at ?? Infinity) > 2000 && odd(at) ? 20 : 12),
    })
    const drop = log.find((c) => c.from === 2)!
    expect(drop).toMatchObject({ to: 1.75, bounced: true, dwellMs: 8000 })
  })

  it('reads a sustained rise in frame time at a level that fit as throttling: one drop, and a minute before raising', () => {
    // The S21's GPU clock falls to 443 of 840 MHz within 90 s of a close view while the CPU time stays flat, so
    // the CPU-time heat test never fires. The GPU time at 2 creeps up from 20 s (jitter +-4 ms).
    const { state, clock, log } = setup()
    let frame = 0
    sim(state, clock, log, {
      s: 120,
      kind: 'close',
      gpu: (dpr, at) => (10 + 0.12 * Math.max(0, t(at) - 20) + 4 * Math.sin(frame++ * 1.7)) * (dpr / 2) ** 2,
    })
    expect(log[0]).toMatchObject({ from: 2, to: 1.75, reason: 'thermal', bounced: false })
    expect(log.some((c) => c.reason === 'raise')).toBe(false)
  })

  it('climbs the system view though CPU plus start lag passes 0.75 budgets, when every frame fits', () => {
    // sweep13 round 2: the system view made no change in 30 s with perfect frames. The S21's start lag runs
    // 2-7 ms (lagMedian 6.6 in hold13) on ~6 ms of CPU: past 12.5 ms, every interval counted as CPU-bound.
    const { state, clock, log } = setup()
    sim(state, clock, log, { s: 30, cpu: () => 5.7, lag: () => 7 })
    expect(log.every((c) => c.reason === 'raise')).toBe(true)
    expect(state.dpr).toBe(3)
  })

  it('earth-100km held at throttle for 5 minutes: each raise back that bounces doubles the hold', () => {
    const { state, clock, log } = setup()
    const throttledAt = (dpr: number) => (dpr >= 2 ? 30 : dpr >= 1.75 ? 60 : Infinity)
    sim(state, clock, log, {
      s: 300,
      kind: 'close',
      gpu: (dpr, at) => (t(at) >= throttledAt(dpr) && t(at) % 3 < 0.5 && odd(at) ? 20 : 12),
    })
    expect(log.slice(0, 2).map((c) => c.reason)).toEqual(['thermal', 'thermal'])
    expect(log.some((c) => c.to === 2)).toBe(false)
    const raises = log.filter((c) => c.reason === 'raise')
    // 1.75 back after a minute, then two; never a bounce every ~10 s.
    expect(raises.length).toBeLessThanOrEqual(2)
    expect(raises[0].at - log[1].at).toBeGreaterThanOrEqual(60000)
    if (raises[1]) expect(raises[1].at - raises[0].at).toBeGreaterThanOrEqual(120000)
  })

  it('does not ratchet real CPU work down on a noisy p95: ends at 2', () => {
    // Pure CPU (25 ms, 6% of frames 40 ms), nothing scales with pixels: the p95 jumps 33 <-> 50 ms on noise.
    for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
      const { state, clock, log } = setup()
      let x = seed * 7919
      const rand = () => ((x = (x * 48271) % 2147483647) / 2147483647)
      sim(state, clock, log, { s: 120, kind: 'close', gpu: () => 5, cpu: () => (rand() < 0.06 ? 40 : 25) })
      expect(state.dpr).toBe(2)
      expect(log.filter((c) => c.reason === 'probe').length).toBeLessThanOrEqual(2)
    }
  })

  it('does not ratchet real CPU work whose intervals straddle two vsync counts (median flips 33 <-> 50)', () => {
    // 26-40 ms of CPU a frame at 60 Hz: about half the intervals 2 vsyncs, half 3. Nothing scales with pixels.
    for (const seed of [1, 2, 3, 4, 5, 6]) {
      for (const base of [26, 27]) {
        const { state, clock, log } = setup()
        let x = seed * 7919
        const rand = () => ((x = (x * 48271) % 2147483647) / 2147483647)
        sim(state, clock, log, { s: 120, kind: 'close', gpu: () => 5, cpu: () => base + 14 * rand() })
        expect(state.dpr).toBe(2)
      }
    }
  })

  it('keeps a throttled close view\'s hold across a trip to the system view and back', () => {
    const { state, clock, log } = setup()
    const throttledAt = (dpr: number) => (dpr >= 2 ? 30 : Infinity)
    const gpu = (dpr: number, at: number) => (t(at) >= throttledAt(dpr) && t(at) % 3 < 0.5 && odd(at) ? 20 : 12)
    sim(state, clock, log, { s: 70, kind: 'close', gpu })
    expect(log.map((c) => [c.from, c.to, c.reason])).toEqual([[2, 1.75, 'thermal']])
    sim(state, clock, log, { s: 3, gpu: () => 5 })
    const back = log.length
    sim(state, clock, log, { s: 20, kind: 'close', gpu })
    // Back at 1.75 under the same hold: no raise to 2 before the minute is up.
    expect(log[back]).toMatchObject({ to: 1.75, reason: 'kind' })
    expect(log.slice(back + 1).filter((c) => c.reason === 'raise')).toEqual([])
  })

  it('a CPU verdict after a probe inside a raise\'s probation leaves the dwell as it was', () => {
    const { state, clock, log } = setup(3, 2.5)
    sim(state, clock, log, { s: 7 })
    expect(state.dpr).toBe(2.75)
    // A main-thread burst right after the raise: probe, restored as cpu.
    sim(state, clock, log, { s: 8, cpu: () => 20 })
    expect(log.map((c) => c.reason)).toEqual(['raise', 'probe', 'cpu'])
    expect(state.dwellMs).toBe(DEFAULT_PACED_DPR_CONFIG.raiseDwellMs)
  })

  it('opening in a close view, the first visit to the system view goes to its ceiling', () => {
    const state = createPacedDprState(3, pacedStartDpr(3))
    const clock = { at: 1000 }
    const log: PacedDprChange[] = []
    sim(state, clock, log, { s: 5, kind: 'close', gpu: (dpr) => 28 * (dpr / 2) ** 2 })
    expect(state.dpr).toBeLessThan(2)
    sim(state, clock, log, { s: 1 })
    expect(state.dpr).toBe(3)
    expect(log[log.length - 1]).toMatchObject({ to: 3, reason: 'kind' })
  })

  it('starts the system view at the display ratio (3 on the S21) and holds it there', () => {
    // sweep13sys: dpr 3 in the system view costs ~1 ms of replay and no frames (16.7/16.8).
    expect(pacedStartDpr(3)).toBe(3)
    expect(pacedStartDpr(2.5)).toBe(2.5)
    expect(pacedStartDpr(1)).toBe(1)
    const state = createPacedDprState(3, pacedStartDpr(3))
    const clock = { at: 1000 }
    const log: PacedDprChange[] = []
    sim(state, clock, log, { s: 30, gpu: () => 7, cpu: () => 6, lag: () => 3 })
    expect(log).toEqual([])
    expect(state.dpr).toBe(3)
    expect(pacedDprSettled(state)).toBe(true)
    // A close view first: its own ceiling.
    const close = createPacedDprState(3, pacedStartDpr(3))
    sim(close, { at: 1000 }, log, { s: 2, kind: 'close' })
    expect(log).toEqual([expect.objectContaining({ from: 3, to: 2, reason: 'ceiling' })])
  })
})

describe('paced dpr under the idle cap (tides-0oi.31)', () => {
  const sample = (at: number, intervalMs: number, capped: boolean) => ({
    at,
    intervalMs,
    cpuMs: 4,
    lagMs: 0.5,
    kind: 'system' as ViewKind,
    nativeDpr: 3,
    capped,
  })

  it('leaves the state unchanged for capped samples, however long they run', () => {
    const { state, clock, log } = setup(3, 2)
    sim(state, clock, log, { s: 30, gpu: () => 6 })
    const dpr = state.dpr
    const count = state.count
    const settleUntil = state.settleUntil
    // 60 s of 30 Hz frames, every one a 'miss' at the 60 Hz target.
    for (let i = 0; i < 1800; i++) {
      clock.at += 1000 / 30
      stepPacedDpr(state, sample(clock.at, 1000 / 30, true))
    }
    expect(state.dpr).toBe(dpr)
    expect(state.count).toBe(count)
    expect(state.settleUntil).toBe(settleUntil)
    expect(state.paused).toBe(true)
  })

  it('restarts the window on the first uncapped sample, then settles and keeps the ratio at 60 Hz', () => {
    const { state, clock, log } = setup(3, 2)
    sim(state, clock, log, { s: 30, gpu: () => 6 })
    const dpr = state.dpr
    for (let i = 0; i < 300; i++) {
      clock.at += 1000 / 30
      stepPacedDpr(state, sample(clock.at, 1000 / 30, true))
    }
    clock.at += 1000 / 60
    stepPacedDpr(state, sample(clock.at, 1000 / 60, false))
    expect(state.paused).toBe(false)
    expect(state.count).toBe(0)
    expect(state.settleUntil).toBe(clock.at + DEFAULT_PACED_DPR_CONFIG.settleMs)
    const changes = log.length
    sim(state, clock, log, { s: 30, gpu: () => 6 })
    expect(state.dpr).toBe(dpr)
    expect(log.slice(changes).filter((c) => c.reason === 'drop' || c.reason === 'fast')).toEqual([])
    expect(state.count).toBeGreaterThan(0)
  })

  it('would drop at 30 Hz frames without the flag', () => {
    const { state, clock, log } = setup(3, 2)
    sim(state, clock, log, { s: 30, gpu: () => 6 })
    const dpr = state.dpr
    for (let i = 0; i < 1800; i++) {
      clock.at += 1000 / 30
      stepPacedDpr(state, sample(clock.at, 1000 / 30, false))
    }
    expect(state.dpr).toBeLessThan(dpr)
  })
})

describe('pacedDprSettled: when the idle cap may engage (tides-0oi.31)', () => {
  const still: IdleInput = {
    now: 0,
    activityAt: -Infinity,
    timeScale: 1,
    jumping: false,
    demo: false,
    ship: false,
    sceneReady: true,
    openingDone: true,
    dprSettled: true,
    busy: false,
  }
  /** Steps `s` seconds, half a second at a time, logging the ratio and whether a still view would be idle. */
  function track(state: PacedDprState, clock: { at: number }, log: PacedDprChange[], s: number, run: Omit<Run, 's'> = {}) {
    const out: { dpr: number; idle: boolean }[] = []
    for (let i = 0; i < s * 2; i++) {
      sim(state, clock, log, { ...run, s: 0.5 })
      out.push({ dpr: state.dpr, idle: isIdle({ ...still, dprSettled: pacedDprSettled(state, run.config) }) })
    }
    return out
  }

  it('holds idle off while the system view climbs from 2 to 3, and engages once at 3', () => {
    const { state, clock, log } = setup(3, 2)
    const steps = track(state, clock, log, 60, { gpu: () => 5 })
    const top = steps.findIndex((x) => x.dpr === 3)
    expect(top).toBeGreaterThan(0)
    expect(steps.slice(0, top).every((x) => !x.idle)).toBe(true)
    expect(steps.slice(0, top).some((x) => x.dpr > 2)).toBe(true)
    // Not on the raise to 3 itself: it must hold heldMs first (a drop before then is a bounce).
    expect(steps[top].idle).toBe(false)
    const judged = top + (2 * DEFAULT_PACED_DPR_CONFIG.heldMs) / 1000
    expect(steps.slice(top, judged - 1).every((x) => !x.idle)).toBe(true)
    expect(steps.slice(judged + 4).every((x) => x.idle)).toBe(true)
    expect(state.dpr).toBe(3)
  })

  it('engages after a raise bounces', () => {
    const { state, clock, log } = setup(3, 2)
    // 2.5 and up miss the 60 Hz budget: the raise to 2.5 drops back.
    const steps = track(state, clock, log, 60, { gpu: (dpr) => (dpr >= 2.5 ? 22 : 5) })
    const bounce = log.findIndex((c) => c.bounced)
    expect(bounce).toBeGreaterThanOrEqual(0)
    expect(state.dpr).toBeLessThan(2.5)
    expect(steps[steps.length - 1].idle).toBe(true)
    // ...and was off before the bounce settled it.
    expect(steps.slice(0, 4).every((x) => !x.idle)).toBe(true)
  })

  it('engages at once under fixed or off', () => {
    const state = createPacedDprState(3, 2)
    expect(pacedDprSettled(state, parsePacedDprConfig('?dprctl=fixed:2', () => {})!)).toBe(true)
    expect(pacedDprSettled(state, parsePacedDprConfig('?dprctl=off', () => {})!)).toBe(true)
    expect(pacedDprSettled(state)).toBe(false)
  })

  it('stays put under capped samples: the settled verdict holds through the cap', () => {
    const { state, clock, log } = setup(3, 2)
    track(state, clock, log, 3, { gpu: () => 5 })
    const before = pacedDprSettled(state)
    for (let i = 0; i < 300; i++) {
      clock.at += 1000 / 30
      stepPacedDpr(state, { at: clock.at, intervalMs: 1000 / 30, cpuMs: 4, lagMs: 0.5, kind: 'system', nativeDpr: 3, capped: true })
    }
    expect(pacedDprSettled(state)).toBe(before)
  })
})

describe('viewKindOf', () => {
  it('ranks a demo over ship mode over close zoom', () => {
    expect(viewKindOf({ demo: {}, shipMode: true, closeZoom: true })).toBe('demo')
    expect(viewKindOf({ demo: null, shipMode: true, closeZoom: true })).toBe('ship')
    expect(viewKindOf({ demo: null, shipMode: false, closeZoom: true })).toBe('close')
    expect(viewKindOf({ demo: null, shipMode: false, closeZoom: false })).toBe('system')
  })
})

describe('parsePacedDprConfig', () => {
  it('is null without the param', () => {
    expect(parsePacedDprConfig('?quality=low')).toBeNull()
  })

  it('reads off, fixed and tuned keys over the defaults', () => {
    expect(parsePacedDprConfig('?dprctl=targetHz:120')?.targetHz).toBe(120)
    expect(parsePacedDprConfig('?dprctl=off', vi.fn())).toEqual({ ...DEFAULT_PACED_DPR_CONFIG, off: true })
    expect(parsePacedDprConfig('?dprctl=fixed:2.5')?.fixed).toBe(2.5)
    expect(parsePacedDprConfig('?dprctl=raiseDwellMs:1000,heldMs:30000')).toEqual({
      ...DEFAULT_PACED_DPR_CONFIG,
      raiseDwellMs: 1000,
      heldMs: 30000,
    })
    expect(parsePacedDprConfig('?dprctl=')).toEqual(DEFAULT_PACED_DPR_CONFIG)
  })

  it('clamps out-of-range values and skips garbage with a warning', () => {
    const warn = vi.fn()
    expect(parsePacedDprConfig('?dprctl=minSamples:1000', vi.fn())?.minSamples).toBe(256)
    const config = parsePacedDprConfig('?dprctl=floor:9,minSamples:2.7,fixed:-1,bogus:3,windowMs:abc,,:,dropP95,%00', warn)
    expect(config).toEqual({ ...DEFAULT_PACED_DPR_CONFIG, floor: 4, minSamples: 5, fixed: 0.5 })
    expect(warn).toHaveBeenCalledTimes(8)
  })
})

describe('dprControllerMode', () => {
  it('paces both tiers, with or without a ?dprctl= that tunes it', () => {
    expect(dprControllerMode(null)).toBe('paced')
    expect(dprControllerMode(DEFAULT_PACED_DPR_CONFIG)).toBe('paced')
    expect(dprControllerMode(HIGH_TIER_PACED_DPR_CONFIG)).toBe('paced')
  })

  it('fixes the ratio under dprctl=off or fixed:x', () => {
    expect(dprControllerMode({ ...DEFAULT_PACED_DPR_CONFIG, off: true })).toBe('fixed')
    expect(dprControllerMode({ ...HIGH_TIER_PACED_DPR_CONFIG, fixed: 3 })).toBe('fixed')
  })
})

describe('the high tier (tides-kx6p.2)', () => {
  const config = HIGH_TIER_PACED_DPR_CONFIG
  const high = () => ({ state: createPacedDprState(2, pacedStartDpr(2, config), config), clock: { at: 1000 }, log: [] as PacedDprChange[] })
  /** Fill-bound: the cost at 2x scaled by pixel count. */
  const fill = (msAt2: number) => (dpr: number) => msAt2 * (dpr / 2) ** 2

  it('has its own defaults, which a ?dprctl= tunes', () => {
    expect(pacedDprDefaults(true)).toBe(DEFAULT_PACED_DPR_CONFIG)
    expect(pacedDprDefaults(false)).toBe(config)
    expect(pacedStartDpr(2, config)).toBe(2)
    expect(pacedStartDpr(3, config)).toBe(2)
    expect(parsePacedDprConfig('?dprctl=targetHz:120', () => {}, config)).toEqual({ ...config, targetHz: 120 })
  })

  it('keeps 2x in every view that fits the frame, at 60 Hz and at 120', () => {
    // 150 km over Arizona on an M4 Pro: 13.4 ms at 2x, which the GPU timer
    // read as 18 to 35 ms and took to 1x.
    for (const vsync of [VSYNC, 1000 / 120]) {
      for (const kind of ['system', 'close', 'ship'] as const) {
        const { state, clock, log } = high()
        sim(state, clock, log, { s: 120, kind, native: 2, vsync: () => vsync, gpu: fill(13.4), config })
        expect(state.dpr).toBe(2)
        expect(log.filter((c) => c.from !== c.to)).toEqual([])
      }
    }
  })

  it('takes a GPU that draws 2x in 40 ms down to where it fits, within 6 s, and holds there', () => {
    // 40 ms at 2x: 30.6 at 1.75, 22.5 at 1.5 (two vsyncs still), 15.6 at 1.25.
    const { state, clock, log } = high()
    sim(state, clock, log, { s: 6, kind: 'close', native: 2, gpu: fill(40), config })
    expect(state.dpr).toBe(1.25)
    const settled = log.length
    sim(state, clock, log, { s: 300, kind: 'close', native: 2, gpu: fill(40), config })
    expect(state.dpr).toBe(1.25)
    // A try at 1.5 now and then, each twice as long after the last, up to about a minute.
    const tries = log.slice(settled).filter((c) => c.reason === 'raise')
    expect(tries.length).toBeLessThanOrEqual(7)
    const gaps = tries.slice(1).map((c, i) => c.at - tries[i].at)
    expect(gaps[0]).toBeGreaterThan(2 * config.raiseDwellMs)
    expect(gaps[gaps.length - 1]).toBeGreaterThan(config.dwellCapMs)
  })

  // A burst of long frames now and then, as tiles upload: every 9th frame of each 3 s' first 1.5 s.
  const bursts = (from: number, until: number, ms = 12) => {
    let i = 0
    return (dpr: number, at: number) => (at >= from && at < until && dpr === 2 && at % 3000 < 1500 && ++i % 9 === 0 ? 20 : ms)
  }

  it('does not read the CPU time of a zoom in as heat: a held level keeps its one strike', () => {
    // 2 ms of CPU a frame, 3 ms from 40 s on as the tiles stream, and 0.35 s of scattered misses then.
    const run = (config: PacedDprConfig) => {
      const { state, clock, log } = high()
      let i = 0
      const gpu = (_dpr: number, at: number) => (at >= 45000 && at < 45350 && ++i % 2 === 0 ? 20 : 12)
      sim(state, clock, log, { s: 60, kind: 'close', native: 2, cpu: (at) => (at < 41000 ? 2 : 3), gpu, config })
      return { state, log }
    }
    const phone = run({ ...config, heatRise: DEFAULT_PACED_DPR_CONFIG.heatRise })
    expect(phone.log.map((c) => c.reason)).toContain('thermal')
    const desk = run(config)
    expect(desk.state.dpr).toBe(2)
    expect(desk.log.filter((c) => c.from !== c.to)).toEqual([])
  })

  it('tries a level again 20 s after a drop held it off, while a CPU probe still waits 60', () => {
    expect(config.thermalDwellMs).toBe(20000)
    expect(config.cpuHoldMs).toBe(DEFAULT_PACED_DPR_CONFIG.cpuHoldMs)
    expect(DEFAULT_PACED_DPR_CONFIG.cpuHoldMs).toBe(DEFAULT_PACED_DPR_CONFIG.thermalDwellMs)
    expect(parsePacedDprConfig('?dprctl=cpuHoldMs:5000', () => {}, config)).toEqual({ ...config, cpuHoldMs: 5000 })
    // Misses that keep coming at a level that held: a strike, then a drop that holds 2x off.
    const backAfter = (config: PacedDprConfig) => {
      const { state, clock, log } = high()
      sim(state, clock, log, { s: 180, kind: 'close', native: 2, gpu: bursts(20000, 40000), config })
      const drop = log.find((c) => c.reason === 'thermal')!
      const raise = log.find((c) => c.reason === 'raise' && c.at > drop.at)!
      expect(state.dpr).toBe(2)
      return raise.at - drop.at
    }
    const high20 = backAfter(config)
    expect(high20).toBeGreaterThanOrEqual(20000)
    expect(high20).toBeLessThan(30000)
    expect(backAfter({ ...config, thermalDwellMs: 60000 })).toBeGreaterThanOrEqual(60000)
  })

  it('follows the display up at once when a window at its ceiling moves to a sharper one', () => {
    const moved = (config: PacedDprConfig) => {
      const state = createPacedDprState(1, pacedStartDpr(1, config), config)
      const clock = { at: 1000 }
      const log: PacedDprChange[] = []
      sim(state, clock, log, { s: 5, kind: 'close', native: 1, config })
      expect(state.dpr).toBe(1)
      sim(state, clock, log, { s: 0.1, kind: 'close', native: 2, config })
      return { state, clock, log }
    }
    const desk = moved(config)
    expect(desk.state.dpr).toBe(2)
    expect(desk.log[desk.log.length - 1].reason).toBe('ceiling')
    // Without it (the low tier), a level a dwell.
    const phone = moved({ ...config, riseWithDisplay: false })
    expect(phone.state.dpr).toBe(1)
    // A ratio under its ceiling stays where it is: 1.5 of 2 on a move to 3 (capped at 2), and a drop back to 1x snaps down.
    const under = high()
    sim(under.state, under.clock, under.log, { s: 6, kind: 'close', native: 2, gpu: fill(28), config })
    const at = under.state.dpr
    expect(at).toBeLessThan(2)
    sim(under.state, under.clock, under.log, { s: 0.1, kind: 'close', native: 3, gpu: fill(28), config })
    expect(under.state.dpr).toBe(at)
    sim(desk.state, desk.clock, desk.log, { s: 0.1, kind: 'close', native: 1, config })
    expect(desk.state.dpr).toBe(1)
  })

  it('goes to 1x, the floor, where nothing above it fits', () => {
    const { state, clock, log } = high()
    sim(state, clock, log, { s: 10, kind: 'close', native: 2, gpu: fill(64), config })
    expect(state.dpr).toBe(1)
  })
})
