// Picks on press, commits on a tap (tides-cw7k). The target is whatever was
// under the press: by the release a body at speed, or the eye easing, can have
// moved it off the pointer, and another one under it. A release only says
// whether the gesture was a tap or the start of a drag or a pinch.

/** A press that strays further than this, CSS px, is a drag. [TUNE] */
export const TAP_SLOP_PX = 8

export interface TapTracker {
  /**
   * What to do if the press now down by `pointerId` ends as a tap: one primary
   * pointer and button, released, having barely moved. Call from that press's
   * pointerdown; the next press drops it.
   */
  pick(pointerId: number, commit: () => void): void
  dispose(): void
}

/**
 * Follows the gestures on `target` (the window), in the capture phase: a new
 * press drops the last one's target before any handler can pick its own, and
 * each gesture is seen whole, whatever stops its events on the way.
 */
export function listenForTaps(
  target: Pick<Window, 'addEventListener' | 'removeEventListener'>
): TapTracker {
  const pointers = new Set<number>()
  // The primary pointer's gesture, while it can still end as a tap.
  let press: { id: number; x: number; y: number; commit?: () => void } | null = null

  const strayed = (event: PointerEvent) =>
    Math.hypot(event.clientX - press!.x, event.clientY - press!.y) > TAP_SLOP_PX

  const down = (event: PointerEvent) => {
    // A primary press starts a new gesture, whatever releases were lost.
    if (event.isPrimary) {
      pointers.clear()
      press =
        event.button === 0
          ? { id: event.pointerId, x: event.clientX, y: event.clientY }
          : null
    }
    pointers.add(event.pointerId)
    if (pointers.size > 1) press = null
  }
  const move = (event: PointerEvent) => {
    if (event.pointerId === press?.id && strayed(event)) press = null
  }
  const up = (event: PointerEvent) => {
    pointers.delete(event.pointerId)
    if (event.pointerId !== press?.id) return
    const commit = strayed(event) ? undefined : press.commit
    press = null
    commit?.()
  }
  const cancel = (event: PointerEvent) => {
    pointers.delete(event.pointerId)
    if (event.pointerId === press?.id) press = null
  }

  // An object: Node's EventTarget, the tests', ignores a bare `true` on removal.
  const capture = { capture: true }
  const listeners = [
    ['pointerdown', down],
    ['pointermove', move],
    ['pointerup', up],
    ['pointercancel', cancel],
  ] as const
  for (const [type, listener] of listeners) target.addEventListener(type, listener, capture)

  return {
    pick(pointerId, commit) {
      if (press?.id === pointerId) press.commit = commit
    },
    dispose() {
      for (const [type, listener] of listeners) target.removeEventListener(type, listener, capture)
      press = null
    },
  }
}
