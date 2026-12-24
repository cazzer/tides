import { describe, expect, it } from 'vitest'
import { dprLevels, maxDpr } from './adaptive-dpr'

describe('maxDpr and dprLevels', () => {
  it('caps the display ratio to [1, 2]', () => {
    expect(maxDpr(3)).toBe(2)
    expect(maxDpr(0.9)).toBe(1)
    expect(maxDpr(1.5)).toBe(1.5)
    expect(maxDpr(0)).toBe(1)
    expect(maxDpr(3, 3)).toBe(3)
    expect(maxDpr(3.5, 3)).toBe(3)
  })

  it('steps down by 0.25 to 1', () => {
    expect(dprLevels(2)).toEqual([2, 1.75, 1.5, 1.25, 1])
    expect(dprLevels(1.5)).toEqual([1.5, 1.25, 1])
    expect(dprLevels(1.1)).toEqual([1.1, 1])
    expect(dprLevels(1)).toEqual([1])
  })
})
