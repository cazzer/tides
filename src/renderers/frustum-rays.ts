// A perspective camera's eye and its frustum's four corner rays in an
// object's own frame (tides-kx6p.2), for the tests that rule a whole view
// out before it is drawn (aurora-cull.ts, cloud-clear.ts). Every ray the
// camera draws lies between the four: a cone about any axis is convex, so
// the widest angle a corner makes with that axis bounds them all.
import * as THREE from 'three'

const toLocal = new THREE.Matrix4()
const NDC: readonly (readonly [number, number])[] = [[-1, -1], [1, -1], [1, 1], [-1, 1]]

/** Four vectors to hold frustumRays()' corners. */
export const cornerScratch = (): THREE.Vector3[] => [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()]

/**
 * Sets `eye` to `camera`'s position and `corners` (four vectors) to its
 * corner rays, unit, both in `object`'s frame (world matrices current).
 * False for a camera that isn't perspective, whose rays share no eye.
 */
export function frustumRays(object: THREE.Object3D, camera: THREE.Camera, eye: THREE.Vector3, corners: THREE.Vector3[]): boolean {
  if (!(camera as THREE.PerspectiveCamera).isPerspectiveCamera) return false
  toLocal.copy(object.matrixWorld).invert()
  eye.setFromMatrixPosition(camera.matrixWorld).applyMatrix4(toLocal)
  NDC.forEach(([x, y], i) =>
    corners[i]
      .set(x, y, 0.5)
      .applyMatrix4(camera.projectionMatrixInverse)
      .normalize()
      .transformDirection(camera.matrixWorld)
      .transformDirection(toLocal)
  )
  return true
}

/** The smallest cosine a corner ray makes with straight down from `eye`
 * (toward the frame's origin): every ray of the frustum is within that
 * angle of the nadir when it is over 0. */
export function leastCosineDown(eye: THREE.Vector3, corners: readonly THREE.Vector3[]): number {
  const r = eye.length()
  let down = 1
  for (const corner of corners) down = Math.min(down, -eye.dot(corner) / r)
  return down
}
