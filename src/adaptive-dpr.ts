// The pixel ratios the canvas steps between (tides-nlk): from the display's
// ratio down in quarters. What picks one each frame is paced-dpr.ts.
//
// The first controller (tides-nlk) lived here: it timed each frame with a
// GPU timer query (EXT_disjoint_timer_query_webgl2 TIME_ELAPSED) against a
// 12 ms budget. It is gone (tides-kx6p.2) because that reading isn't the
// frame's cost. On Chrome over Metal each submission is timed from when it
// is queued to when the GPU finishes it, so it counts the wait behind
// whatever the GPU is still drawing: the same three scene passes read 31.8
// ms sent as one submission and 54.5 ms split in three by flushes (29.5 ms
// by the clock either way, M4 Pro), and a frame sent before the last one
// has finished reads the rest of that one too. So at 2x a 3000 km view of
// Earth read 10.7 ms at 60 Hz and 21.5 ms with frames back to back, as on
// a 120 Hz display, and a 150 km view 18.1 ms and 34.9 ms for 13.4 ms of
// work: the reading rose most where the frame neared the display's
// interval, which is where it decided, and the ratio fell to 1 in views
// that held 60 fps at 2.

export const DPR_STEP = 0.25
export const DPR_FLOOR = 1

/** The ceiling: R3F's default [1, 2] applied to the display's ratio (cap 2). */
export function maxDpr(devicePixelRatio: number, cap = 2): number {
  return Math.min(Math.max(devicePixelRatio || 1, 1), cap)
}

/** max, then each multiple of DPR_STEP below it down to DPR_FLOOR. */
export function dprLevels(max: number): number[] {
  const levels = [max]
  // The epsilon keeps an exact multiple (2) from listing itself twice.
  for (let k = Math.ceil(max / DPR_STEP - 1e-9) - 1; k * DPR_STEP >= DPR_FLOOR; k--) {
    levels.push(k * DPR_STEP)
  }
  return levels
}
