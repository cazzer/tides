import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import { sphereRaycast } from './renderers/sphere-pick'
import { listenForTaps, TAP_SLOP_PX } from './tap'

// A window to fire pointer events at, and the tracker listening on it.
function setup() {
  const target = new EventTarget()
  const taps = listenForTaps(target as unknown as Window)
  const fire = (type: string, x: number, y: number, id = 1, { isPrimary = id === 1, button = 0 } = {}) => {
    target.dispatchEvent(
      Object.assign(new Event(type), { pointerId: id, isPrimary, button, clientX: x, clientY: y })
    )
  }
  const committed: string[] = []
  // A press on `name`, as a body's pointerdown handler sees it.
  const press = (name: string | null, x = 10, y = 10, id = 1, options = {}) => {
    fire('pointerdown', x, y, id, options)
    if (name) taps.pick(id, () => committed.push(name))
  }
  return { fire, press, committed, taps }
}

const DRAG = TAP_SLOP_PX * 5

describe('listenForTaps', () => {
  it('commits what was pressed on a release in place, or nearly, and only then', () => {
    const { fire, press, committed } = setup()
    press('earth')
    fire('pointermove', 12, 11)
    expect(committed).toEqual([])
    fire('pointerup', 12, 11)
    expect(committed).toEqual(['earth'])
  })

  it('commits once a release', () => {
    const { fire, press, committed } = setup()
    press('earth')
    fire('pointerup', 10, 10)
    fire('pointerup', 10, 10)
    expect(committed).toEqual(['earth'])
  })

  it('commits nothing for a drag', () => {
    const { fire, press, committed } = setup()
    press('earth')
    fire('pointermove', 10 + DRAG, 10)
    fire('pointerup', 10 + DRAG, 10)
    expect(committed).toEqual([])
  })

  it('commits nothing for a release far off, moves unseen', () => {
    const { fire, press, committed } = setup()
    press('earth')
    fire('pointerup', 10, 10 + DRAG)
    expect(committed).toEqual([])
  })

  it('commits nothing for a drag out and back', () => {
    const { fire, press, committed } = setup()
    press('earth')
    fire('pointermove', 10 + DRAG, 10)
    fire('pointermove', 10, 10)
    fire('pointerup', 10, 10)
    expect(committed).toEqual([])
  })

  it('commits nothing once a second finger joins, whichever lifts first', () => {
    for (const order of [[1, 2], [2, 1]]) {
      const { fire, press, committed } = setup()
      press('earth', 10, 10, 1)
      press('moon', 50, 50, 2)
      for (const id of order) fire('pointerup', id === 1 ? 10 : 50, id === 1 ? 10 : 50, id)
      expect(committed).toEqual([])
    }
  })

  it('commits nothing for a cancelled press', () => {
    const { fire, press, committed } = setup()
    press('earth')
    fire('pointercancel', 10, 10)
    fire('pointerup', 10, 10)
    expect(committed).toEqual([])
  })

  it('commits nothing for another button than the primary', () => {
    const { fire, press, committed } = setup()
    press('earth', 10, 10, 1, { button: 2 })
    fire('pointerup', 10, 10)
    expect(committed).toEqual([])
  })

  it('drops a target whose release was lost when a press on nothing follows', () => {
    const { fire, press, committed } = setup()
    press('earth')
    press(null)
    fire('pointerup', 10, 10)
    expect(committed).toEqual([])
  })

  it('commits nothing for a press on nothing', () => {
    const { fire, press, committed } = setup()
    press('earth')
    fire('pointerup', 10, 10)
    press(null)
    fire('pointerup', 10, 10)
    expect(committed).toEqual(['earth'])
  })

  it('commits the next press after a lost release', () => {
    const { fire, press, committed } = setup()
    press('earth')
    press('moon', 50, 50, 2)
    press('sun')
    fire('pointerup', 10, 10)
    expect(committed).toEqual(['sun'])
  })

  it('commits nothing once disposed', () => {
    const { fire, press, committed, taps } = setup()
    taps.dispose()
    press('earth')
    fire('pointerup', 10, 10)
    expect(committed).toEqual([])
  })
})

// Earth over another body, or over nothing; the eye looks down on it. The press
// picks by raycast, as R3F's pointerdown does, and Earth moves before release.
describe('a body that moves off before the release', () => {
  const body = (name: string, z: number) => {
    const mesh = new THREE.Mesh(new THREE.SphereGeometry(1), new THREE.MeshBasicMaterial())
    mesh.name = name
    mesh.position.z = z
    mesh.raycast = sphereRaycast
    mesh.updateMatrixWorld()
    return mesh
  }
  const ray = new THREE.Raycaster(new THREE.Vector3(0, 0, 20), new THREE.Vector3(0, 0, -1))

  for (const [behind, rest] of [['a second body behind', [body('sun', -10)]], ['empty sky behind', []]] as const) {
    it(`is still the one focused, with ${behind}`, () => {
      const { fire, press, committed } = setup()
      const earth = body('earth', 0)
      const scene = [earth, ...rest]
      press(ray.intersectObjects(scene)[0].object.name)
      earth.position.x = 8
      earth.updateMatrixWorld()
      expect(ray.intersectObjects(scene).map((hit) => hit.object.name)).toEqual(rest.map((m) => m.name))
      fire('pointerup', 10, 10)
      expect(committed).toEqual(['earth'])
    })
  }
})
