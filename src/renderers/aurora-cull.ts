// Whether the aurora's shell can add anything to a camera's picture
// (tides-kx6p.2). Its fragment shader (shaders/aurora/fragment.frag) runs on
// every pixel the shell's caps cover, twice where both faces are drawn, and
// in close views of the day side or of the ground every one of them ends in
// a discard or adds black: ~1.6 ms a frame at 2x on an M4 Pro at 150 km and
// below. Both tests here are the shader's own, taken over the whole frustum,
// so a shell they skip would have drawn nothing.
import * as THREE from 'three'
import { cornerScratch, frustumRays, leastCosineDown } from './frustum-rays'

/** A dot product must clear its mark by this much, and a length by
 * RADIUS_MARGIN of itself (some 640 m at Earth, against float32 sums of
 * squares good to about a millionth), so the GPU's rounding can't put a
 * pixel on the other side of it. */
const MARGIN = 1e-3
const RADIUS_MARGIN = 1e-4

/** The shader's twilight fade (`dark`) is 0 from this sine of the Sun's
 * elevation up. */
export const AURORA_DARK_BELOW = 0.1

/**
 * True when no ray of the frustum can pick up any aurora. `eye` is the
 * camera and `corners` its frustum's four corner rays (unit), in the shell's
 * frame; `inner` and `ground` the shell's base and the sea-level sphere
 * (uInner, uGround); `sun` the shader's uSun.
 *
 * Every ray lies within the largest angle a corner makes with straight
 * down, since a cone about the nadir is convex. Then either
 * - the eye is under the shell's base and all of them meet the ground: the
 *   shader discards each one (and without back faces draws none), or
 * - the eye is over the base and all of them meet it: the march stops
 *   there, so every sample stands within the base's meeting point of the
 *   eye, as seen from the centre, and if the Sun is high enough over all of
 *   that cap each sample's `dark` is 0 and the pixel adds black.
 */
export function auroraDrawsNothing(
  eye: THREE.Vector3,
  corners: readonly THREE.Vector3[],
  inner: number,
  ground: number,
  sun: THREE.Vector3
): boolean {
  const r = eye.length()
  if (!(r > 0)) return false
  const down = leastCosineDown(eye, corners)
  if (!(down > MARGIN)) return false
  // How far the widest ray passes from the centre.
  const pass = r * Math.sqrt(Math.max(1 - down * down, 0))
  if (r < inner * (1 - RADIUS_MARGIN)) return pass < ground * (1 - RADIUS_MARGIN)
  if (!(r > inner * (1 + RADIUS_MARGIN)) || !(pass < inner * (1 - RADIUS_MARGIN))) return false
  // The angle at the centre between the eye and where that ray meets the base.
  const cap = Math.asin(pass / inner) - Math.acos(down)
  const sunAngle = Math.acos(THREE.MathUtils.clamp(eye.dot(sun) / (r * sun.length()), -1, 1))
  const lowest = sunAngle + cap
  return lowest < Math.PI && sun.length() * Math.cos(lowest) > AURORA_DARK_BELOW + MARGIN
}

const eye = new THREE.Vector3()
const corners = cornerScratch()

/**
 * auroraDrawsNothing() for `camera` drawing `shell` (its world matrices
 * current), with the shell material's uniforms. Never for an orthographic
 * camera, whose rays don't start at one eye.
 */
export function auroraHiddenFrom(
  shell: THREE.Object3D,
  camera: THREE.Camera,
  uniforms: { uInner: THREE.IUniform<number>; uGround: THREE.IUniform<number>; uSun: THREE.IUniform<THREE.Vector3> }
): boolean {
  if (!frustumRays(shell, camera, eye, corners)) return false
  return auroraDrawsNothing(eye, corners, uniforms.uInner.value, uniforms.uGround.value, uniforms.uSun.value)
}
