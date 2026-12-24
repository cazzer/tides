import { describe, expect, it } from 'vitest'
import { listenForTaps, TAP_SLOP_PX } from './tap'

// A window to fire pointer events at, and the tracker listening on it.
function setup() {
  const target = new EventTarget()
  const taps = listenForTaps(target as unknown as Window)
  const fire = (type: string, x: number, y: number, id = 1, isPrimary = id === 1) => {
    target.dispatchEvent(
      Object.assign(new Event(type), { pointerId: id, isPrimary, clientX: x, clientY: y })
    )
  }
  // The click the browser sends after a press: detail counts them.
  const click = (detail = 1) => taps.isTap({ detail })
  return { fire, click, taps }
}

const DRAG = TAP_SLOP_PX * 5

describe('listenForTaps', () => {
  it('counts a press and release in place, or nearly, as a tap', () => {
    const { fire, click } = setup()
    fire('pointerdown', 10, 10)
    fire('pointermove', 12, 11)
    fire('pointerup', 12, 11)
    expect(click()).toBe(true)
  })

  it('does not count a drag', () => {
    const { fire, click } = setup()
    fire('pointerdown', 10, 10)
    fire('pointermove', 10 + DRAG, 10)
    fire('pointerup', 10 + DRAG, 10)
    expect(click()).toBe(false)
  })

  it('does not count a release far off, moves unseen', () => {
    const { fire, click } = setup()
    fire('pointerdown', 10, 10)
    fire('pointerup', 10, 10 + DRAG)
    expect(click()).toBe(false)
  })

  it('does not count a drag out and back', () => {
    const { fire, click } = setup()
    fire('pointerdown', 10, 10)
    fire('pointermove', 10 + DRAG, 10)
    fire('pointermove', 10, 10)
    fire('pointerup', 10, 10)
    expect(click()).toBe(false)
  })

  it('does not count a press a second finger joined, whichever lifts first', () => {
    for (const order of [[1, 2], [2, 1]]) {
      const { fire, click } = setup()
      fire('pointerdown', 10, 10, 1)
      fire('pointerdown', 50, 50, 2)
      for (const id of order) fire('pointerup', id === 1 ? 10 : 50, id === 1 ? 10 : 50, id)
      expect(click()).toBe(false)
    }
  })

  it('does not count a cancelled press', () => {
    const { fire, click } = setup()
    fire('pointerdown', 10, 10)
    fire('pointercancel', 10, 10)
    expect(click()).toBe(false)
  })

  it('does not count a keyboard click after a tap', () => {
    const { fire, click } = setup()
    fire('pointerdown', 10, 10)
    fire('pointerup', 10, 10)
    expect(click(0)).toBe(false)
  })

  it('starts afresh with the next press', () => {
    const { fire, click } = setup()
    fire('pointerdown', 10, 10)
    fire('pointerdown', 50, 50, 2)
    // Releases lost.
    fire('pointerdown', 10, 10)
    fire('pointerup', 10, 10)
    expect(click()).toBe(true)
  })

  it('counts nothing before a press, or once disposed', () => {
    const { fire, click, taps } = setup()
    expect(click()).toBe(false)
    taps.dispose()
    fire('pointerdown', 10, 10)
    fire('pointerup', 10, 10)
    expect(click()).toBe(false)
  })
})
