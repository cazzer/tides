// Picking a body by its sphere (tides-cw7k). drei's meshBounds reports the
// distance from the ray's origin to a local-space point, so a body's hit
// sorted by the camera's distance to the scene origin and the Sun, there,
// won over an Earth in front of it. One analytic sphere test, never the
// mesh's triangles (bcaf80e: those cost a click ~13 ms).
import * as THREE from 'three'

const sphere = new THREE.Sphere()
const hit = new THREE.Vector3()

/**
 * A mesh raycast (assign to Mesh.raycast) that hits the near side of the
 * geometry's bounding sphere. From inside the sphere it hits nothing: under
 * Earth's cloud shell, its far side would take taps meant for the open sky.
 * Nor when hidden, itself or an ancestor (a demo's hidden Moon): three's
 * raycaster ignores `visible`.
 */
export function sphereRaycast(
  this: THREE.Mesh,
  raycaster: THREE.Raycaster,
  intersects: THREE.Intersection[]
): void {
  if (!this.visible) return
  for (let o = this.parent; o; o = o.parent) if (!o.visible) return
  if (!this.geometry.boundingSphere) this.geometry.computeBoundingSphere()
  sphere.copy(this.geometry.boundingSphere!).applyMatrix4(this.matrixWorld)
  if (sphere.containsPoint(raycaster.ray.origin)) return
  if (!raycaster.ray.intersectSphere(sphere, hit)) return
  const distance = raycaster.ray.origin.distanceTo(hit)
  if (distance < raycaster.near || distance > raycaster.far) return
  intersects.push({ distance, point: hit.clone(), object: this })
}
