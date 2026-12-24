// Tells a tap from a drag or a pinch (tides-cw7k): a click fires after any of
// them, and R3F's event.delta is only the net displacement, so a drag out and
// back reads as none.

/** A press that strays further than this, CSS px, is a drag. [TUNE] */
export const TAP_SLOP_PX = 8

export interface TapTracker {
  /** Whether `click` ends a tap: one pointer, released, having barely moved. */
  isTap(click: Pick<MouseEvent, 'detail'>): boolean
  dispose(): void
}

/**
 * Follows the gestures on `target` (the window), in the capture phase so each
 * is seen whole before any click handler runs, whatever stops it on the way.
 */
export function listenForTaps(
  target: Pick<Window, 'addEventListener' | 'removeEventListener'>
): TapTracker {
  const pointers = new Set<number>()
  let press: { id: number; x: number; y: number; tap: boolean; released: boolean } | null = null

  const strayed = (event: PointerEvent) =>
    Math.hypot(event.clientX - press!.x, event.clientY - press!.y) > TAP_SLOP_PX

  const down = (event: PointerEvent) => {
    // A primary press starts a new gesture, whatever releases were lost.
    if (event.isPrimary) {
      pointers.clear()
      press = { id: event.pointerId, x: event.clientX, y: event.clientY, tap: true, released: false }
    }
    pointers.add(event.pointerId)
    if (press && pointers.size > 1) press.tap = false
  }
  const move = (event: PointerEvent) => {
    if (press && !press.released && event.pointerId === press.id && strayed(event)) press.tap = false
  }
  const up = (event: PointerEvent) => {
    pointers.delete(event.pointerId)
    if (!press || event.pointerId !== press.id) return
    press.released = true
    if (event.type === 'pointercancel' || strayed(event)) press.tap = false
  }

  // An object: Node's EventTarget, the tests', ignores a bare `true` on removal.
  const capture = { capture: true }
  const listeners = [
    ['pointerdown', down],
    ['pointermove', move],
    ['pointerup', up],
    ['pointercancel', up],
  ] as const
  for (const [type, listener] of listeners) target.addEventListener(type, listener, capture)

  return {
    // detail 0 is a keyboard click, which no press led to.
    isTap: (click) => click.detail !== 0 && press !== null && press.released && press.tap,
    dispose() {
      for (const [type, listener] of listeners) target.removeEventListener(type, listener, capture)
    },
  }
}
