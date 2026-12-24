// Which body a ray picks: every hit sorted by distance, nearest first, as R3F
// does (tides-cw7k).
import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import { sphereRaycast } from './sphere-pick'
import { sunRaycast } from './sun-pick'

function body(name: string, radius: number, position: [number, number, number], raycast = sphereRaycast) {
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(radius, 32, 32), new THREE.MeshBasicMaterial())
  mesh.name = name
  mesh.position.set(...position)
  mesh.raycast = raycast as THREE.Mesh['raycast']
  mesh.updateMatrixWorld()
  return mesh
}

function pick(from: [number, number, number], to: [number, number, number], meshes: THREE.Object3D[], far = Infinity, near = 0) {
  const origin = new THREE.Vector3(...from)
  const raycaster = new THREE.Raycaster(origin, new THREE.Vector3(...to).sub(origin).normalize(), near, far)
  return raycaster.intersectObjects(meshes, false).map((hit) => hit.object.name)
}

const sun = body('sun', 10, [0, 0, 0], sunRaycast as typeof sphereRaycast)
const earth = body('earth', 2, [100, 0, 0])
const moon = body('moon', 0.5, [110, 0, 0])

describe('sphereRaycast', () => {
  it('picks Earth over the Sun behind it', () => {
    expect(pick([108, 0, 0], [100, 0, 0], [sun, earth])[0]).toBe('earth')
  })

  it('picks the Moon in front of Earth', () => {
    expect(pick([130, 0, 0], [100, 0, 0], [earth, moon])[0]).toBe('moon')
  })

  it('picks Earth in front of the Moon', () => {
    expect(pick([80, 0, 0], [100, 0, 0], [moon, earth])[0]).toBe('earth')
  })

  it('reports the distance to the near side, in world space', () => {
    const parent = new THREE.Group()
    parent.position.set(0, 0, 50)
    parent.scale.setScalar(3)
    const child = body('child', 1, [0, 0, 10])
    parent.add(child)
    parent.updateMatrixWorld(true)

    const raycaster = new THREE.Raycaster(new THREE.Vector3(0, 0, 200), new THREE.Vector3(0, 0, -1))
    const [hit] = raycaster.intersectObject(child)
    // Centred at z = 50 + 3 * 10, radius 3.
    expect(hit.distance).toBeCloseTo(200 - 83)
    expect(hit.point.z).toBeCloseTo(83)
  })

  it('hits nothing from inside the sphere, leaving the sky behind it pickable', () => {
    const shell = body('shell', 2.2, [100, 0, 0])
    expect(pick([102.1, 0, 0], [0, 0, 0], [shell])).toEqual([])
    // Outwards from inside, to a moon beyond the shell.
    expect(pick([102.1, 0, 0], [110, 0, 0], [shell, moon])).toEqual(['moon'])
  })

  it('misses a ray that passes the sphere by', () => {
    expect(pick([108, 0, 0], [100, 5, 0], [earth])).toEqual([])
  })

  it('hits nothing when the mesh or an ancestor is hidden', () => {
    const hidden = body('hidden', 0.5, [110, 0, 0])
    hidden.visible = false
    expect(pick([130, 0, 0], [100, 0, 0], [hidden, earth])).toEqual(['earth'])

    const group = new THREE.Group()
    const child = body('child', 0.5, [110, 0, 0])
    group.add(child)
    group.visible = false
    expect(pick([130, 0, 0], [100, 0, 0], [child, earth])).toEqual(['earth'])
    group.visible = true
    expect(pick([130, 0, 0], [100, 0, 0], [child, earth])[0]).toBe('child')
  })

  it("honours the raycaster's near and far", () => {
    expect(pick([108, 0, 0], [100, 0, 0], [earth], 5)).toEqual([])
    expect(pick([108, 0, 0], [100, 0, 0], [earth], Infinity, 7)).toEqual([])
    expect(pick([108, 0, 0], [100, 0, 0], [earth], 7, 5)).toEqual(['earth'])
  })
})
