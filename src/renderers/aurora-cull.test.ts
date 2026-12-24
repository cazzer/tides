import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import { AURORA_DARK_BELOW, auroraDrawsNothing, auroraHiddenFrom } from './aurora-cull'
import { AURORA_SHELL_INNER, AURORA_SHELL_OUTER } from './earth-shells'

const R = 3
const INNER = R * AURORA_SHELL_INNER
const OUTER = R * AURORA_SHELL_OUTER
const KM = R / 6371

// A camera `km` over the point `up` (unit), looking `tilt` degrees off
// straight down toward `toward`.
function cameraOver(up: THREE.Vector3, km: number, tilt = 0, toward = new THREE.Vector3(0, 1, 0)): THREE.PerspectiveCamera {
  const camera = new THREE.PerspectiveCamera(30, 1512 / 860, 0.001, 100)
  camera.position.copy(up).multiplyScalar(R + km * KM)
  const side = toward.clone().addScaledVector(up, -toward.dot(up)).normalize()
  const t = THREE.MathUtils.degToRad(tilt)
  camera.up.copy(up)
  camera.lookAt(camera.position.clone().addScaledVector(up, -Math.cos(t)).addScaledVector(side, Math.sin(t)))
  camera.updateMatrixWorld()
  return camera
}

// The fragment shader's own verdict for one ray (shaders/aurora/fragment.frag,
// with both faces drawn): whether it can add light. Any sample out of the
// twilight fade counts, whatever the ovals.
function rayAddsLight(ro: THREE.Vector3, rd: THREE.Vector3, sun: THREE.Vector3): boolean {
  const b = ro.dot(rd)
  const h = b * b - (ro.dot(ro) - OUTER * OUTER)
  if (h <= 0) return false
  let t0 = Math.max(-b - Math.sqrt(h), 0)
  let t1 = -b + Math.sqrt(h)
  const hi = b * b - (ro.dot(ro) - INNER * INNER)
  if (hi > 0) {
    const tIn = -b - Math.sqrt(hi)
    if (tIn > t0) t1 = Math.min(t1, tIn)
    else {
      if (b < 0 && ro.dot(ro) - b * b < R * R) return false
      t0 = Math.max(t0, -b + Math.sqrt(hi))
    }
  }
  if (t1 - t0 <= 0) return false
  for (let i = 0; i <= 64; i++) {
    const p = ro.clone().addScaledVector(rd, t0 + ((t1 - t0) * i) / 64)
    if (p.normalize().dot(sun) < AURORA_DARK_BELOW) return true
  }
  return false
}

const shell = new THREE.Object3D()
const uniformsFor = (sun: THREE.Vector3) => ({ uInner: { value: INNER }, uGround: { value: R }, uSun: { value: sun } })

// Every ray of a grid over the camera's frustum, by the shader's rule.
function anyRayAddsLight(camera: THREE.PerspectiveCamera, sun: THREE.Vector3): boolean {
  for (let i = 0; i <= 24; i++) {
    for (let j = 0; j <= 24; j++) {
      const rd = new THREE.Vector3((i / 12) - 1, (j / 12) - 1, 0.5).unproject(camera).sub(camera.position).normalize()
      if (rayAddsLight(camera.position, rd, sun)) return true
    }
  }
  return false
}

describe('the aurora shell a camera can get nothing from (tides-kx6p.2)', () => {
  const up = new THREE.Vector3(1, 0.6, -0.3).normalize()
  const noon = up.clone()
  const midnight = up.clone().negate()

  it('is skipped looking down at the ground from under its base, day or night', () => {
    for (const km of [15, 60, 150]) {
      for (const sun of [noon, midnight]) {
        expect(auroraHiddenFrom(shell, cameraOver(up, km), uniformsFor(sun))).toBe(true)
        expect(auroraHiddenFrom(shell, cameraOver(up, km, 45), uniformsFor(sun))).toBe(true)
      }
    }
  })

  it('is drawn once a corner of the view clears the horizon', () => {
    expect(auroraHiddenFrom(shell, cameraOver(up, 15, 80), uniformsFor(midnight))).toBe(false)
    expect(auroraHiddenFrom(shell, cameraOver(up, 60, 70), uniformsFor(noon))).toBe(false)
  })

  it('is skipped from over its base only where the Sun stands over all the base in view', () => {
    expect(auroraHiddenFrom(shell, cameraOver(up, 3000), uniformsFor(noon))).toBe(true)
    expect(auroraHiddenFrom(shell, cameraOver(up, 400), uniformsFor(noon))).toBe(true)
    expect(auroraHiddenFrom(shell, cameraOver(up, 3000), uniformsFor(midnight))).toBe(false)
    // The whole disc, limb and all.
    expect(auroraHiddenFrom(shell, cameraOver(up, 40000), uniformsFor(noon))).toBe(false)
    const dusk = new THREE.Vector3(0, 1, 0).cross(up).normalize()
    expect(auroraHiddenFrom(shell, cameraOver(up, 3000), uniformsFor(dusk))).toBe(false)
  })

  it('never skips a view in which the shader would light a pixel', () => {
    let skipped = 0
    const toward = new THREE.Vector3(0.2, 1, 0.4)
    for (const km of [5, 60, 140, 152, 154, 160, 300, 440, 450, 1000, 3000, 12000]) {
      for (const tilt of [0, 20, 40, 60, 75]) {
        for (let k = 0; k < 12; k++) {
          // The Sun from overhead round to the far side.
          const angle = (k / 11) * Math.PI
          const sun = up.clone().multiplyScalar(Math.cos(angle)).addScaledVector(new THREE.Vector3(0, 1, 0).cross(up).normalize(), Math.sin(angle))
          const camera = cameraOver(up, km, tilt, toward)
          if (!auroraHiddenFrom(shell, camera, uniformsFor(sun))) continue
          skipped++
          expect(anyRayAddsLight(camera, sun), `${km} km, tilt ${tilt}, Sun ${Math.round((angle * 180) / Math.PI)} deg`).toBe(false)
        }
      }
    }
    expect(skipped).toBeGreaterThan(100)
  })

  it('is always drawn for an orthographic camera, and before the uniforms are set', () => {
    const ortho = new THREE.OrthographicCamera()
    ortho.position.copy(up).multiplyScalar(R * 1.005)
    ortho.updateMatrixWorld()
    expect(auroraHiddenFrom(shell, ortho, uniformsFor(noon))).toBe(false)
    expect(auroraDrawsNothing(up.clone().multiplyScalar(R * 1.005), [up.clone().negate()], 0, 0, noon)).toBe(false)
  })
})
