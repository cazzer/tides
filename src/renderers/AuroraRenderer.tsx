// Northern and southern lights (tides-qe5): a thin shell above the clouds,
// ray-marched in the fragment shader. The ovals follow the geomagnetic poles
// and Kp (see ../aurora.ts); with Real weather, Kp comes from NOAA SWPC (the
// last week observed, the next ~3 days forecast) or the CelesTrak archive for
// the sim time (see ../aurora-kp.ts), and near the present the ovals' extent
// and brightness follow SWPC's OVATION nowcast (see ../aurora-ovation.ts).
import { useEffect, useMemo, useRef } from 'react'
import { useFrame, useThree } from '@react-three/fiber'
import * as THREE from 'three'
import { useStore } from '../store'
import {
  DEFAULT_KP,
  geomagneticAxis,
  OVAL_TABLE_HOURS,
  ovalTable,
  steadyGeomagneticAxis,
  sunDirectionLocal,
  swayVisibility,
} from '../aurora'
import { blendOvalTable, ovationWeight, type OvationFit } from '../aurora-ovation'
import { kpFeed } from './kpFeed'
import { ovationFeed } from './ovationFeed'
import { auroraCurtain, CURTAIN_ROWS, CURTAIN_WIDTH } from './auroraCurtain'
import { AURORA_GAIN } from '../lighting'
import { isLowQuality } from '../quality'
import { auroraHiddenFrom } from './aurora-cull'
import { GLOW_LAYER } from './glow/glow'
import { GLOW_ORDER, useGlowOn, useGlowSource } from './glow/glowSources'
import shellVertex from '../shaders/shell/vertex.glsl'
import auroraFragment from '../shaders/aurora/fragment.frag'
import {
  AURORA_RENDER_ORDER,
  AURORA_SHELL_INNER,
  AURORA_SHELL_OUTER,
  pickShellFaces,
  withinShellReach,
} from './earth-shells'

/** [TUNE] The aurora's emission in the glow, against its own on screen. */
const AURORA_GLOW_GAIN = 5
/** The glow's march (tides-64u.4): blurred, it needs few steps, and the
 * curtains' full march drawn a second time cost most of the glow's budget. */
const AURORA_GLOW_STEPS = 6

// The curtains for the glow: the same shader on the same uniforms (one
// object, so every update reaches both), a short march.
function auroraGlowMaterial(material: THREE.ShaderMaterial): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    vertexShader: material.vertexShader,
    fragmentShader: material.fragmentShader,
    defines: { ...material.defines, STEPS: AURORA_GLOW_STEPS },
    uniforms: material.uniforms,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    toneMapped: false,
    forceSinglePass: true,
    // Turned double-sided within the shell's reach, as the View's is.
    userData: { warmSides: [THREE.DoubleSide] },
  })
}

// Each draw sets the gain: the View's and the glow's materials share it.
function setGain(material: THREE.Material, gain: number): void {
  ;(material as THREE.ShaderMaterial).uniforms.uGain.value = gain
}

// Shell heights as fractions of the Earth's radius. Real aurora spans ~100 to
// ~300+ km (1.6-5%); the base sits just above the cloud layer (1.02) and the
// displaced terrain, which this scene exaggerates.
const SHELL_INNER = AURORA_SHELL_INNER
const SHELL_OUTER = AURORA_SHELL_OUTER
// Down to 18° latitude: rays grazing the shell enter it up to ~17° from where
// they meet a storm-time oval (≥ ~38° geographic).
const CAP_THETA = (72 * Math.PI) / 180
/** Seconds for the shown Kp to close most of the gap to a new value. */
const KP_EASE_S = 1.2
/** Seconds for the oval's daily sway to fade in or out with the time speed. */
const SWAY_EASE_S = 0.3

/** Fraction of the way to close toward a target this frame. */
function ease(delta: number, seconds: number) {
  return 1 - Math.exp(-Math.min(delta, 0.25) / seconds)
}

const noRaycast = () => null

// A shell's draw for a camera it can add nothing to (aurora-cull.ts) is
// emptied: onBeforeRender runs once three has already listed the mesh, so
// the draw can't be skipped, but three reads the range after it. The caps
// are shared with the glow's copies, so each draw puts the whole range back.
function drawIfSeen(mesh: THREE.Mesh, shader: THREE.Material, camera: THREE.Camera, geometry: THREE.BufferGeometry) {
  const hidden = auroraHiddenFrom(mesh, camera, (shader as THREE.ShaderMaterial).uniforms as Parameters<typeof auroraHiddenFrom>[2])
  geometry.setDrawRange(0, hidden ? 0 : Infinity)
}
const drawWhole: THREE.Object3D['onAfterRender'] = (_renderer, _scene, _camera, geometry) => geometry.setDrawRange(0, Infinity)

const LOW_QUALITY = isLowQuality()

interface AuroraRendererProps {
  /** The Earth sphere's radius in scene units. */
  radius: number
}

export default function AuroraRenderer({ radius }: AuroraRendererProps) {
  const real = useStore((s) => s.weatherSource) === 'real'
  const low = LOW_QUALITY
  const kp = useRef(DEFAULT_KP)
  const tableKp = useRef(Number.NaN)
  /** The nowcast last seen, kept while its weight fades out. */
  const fit = useRef<OvationFit | null>(null)
  const nowcast = useRef(0)
  const tableFit = useRef<OvationFit | null>(null)
  const tableNowcast = useRef(Number.NaN)
  const table = useRef(new Float32Array(OVAL_TABLE_HOURS * 4))
  const lastTimestamp = useRef<number | null>(null)
  const sway = useRef(1)
  const pole = useMemo(() => new THREE.Vector3(), [])
  // Uniforms are updated through the mesh, not the memoised material.
  const mesh = useRef<THREE.Mesh>(null)
  // The curtains' slow noise, baked once a frame (null: the march's own).
  const curtain = auroraCurtain(useThree((s) => s.gl))

  const material = useMemo(
    () =>
      new THREE.ShaderMaterial({
        vertexShader: shellVertex,
        fragmentShader: auroraFragment,
        // The baked noise paid for more steps on the low tier (tides-0oi.5);
        // without it the march is exactly as before.
        defines: {
          STEPS: low ? (curtain ? 14 : 10) : 24,
          ...(curtain && { CURTAIN_BAKE: 1, CURTAIN_WIDTH, CURTAIN_ROWS }),
        },
        uniforms: {
          uInner: { value: 0 },
          uOuter: { value: 0 },
          uPole: { value: new THREE.Vector3(0, 1, 0) },
          uSun: { value: new THREE.Vector3(1, 0, 0) },
          uOval: {
            value: Array.from({ length: OVAL_TABLE_HOURS }, () => new THREE.Vector4()),
          },
          uKp: { value: DEFAULT_KP },
          uTime: { value: 0 },
          uGain: { value: AURORA_GAIN },
          // Where rays from below the shell meet the ground (DOUBLE_SIDED).
          uGround: { value: 0 },
          uCurtain: { value: curtain?.texture ?? null },
        },
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        // ACES would wash the bright folds toward white; the shader's own
        // shoulder keeps them in range.
        toneMapped: false,
        // Double-sided in ship mode (pickShellFaces), where the shader keeps
        // one face per ray. That program warmed ahead (ship-warmup.ts
        // warmSides): the main view's first close zoom turns to it
        // (tides-tvr.7.4).
        forceSinglePass: true,
        userData: { warmSides: [THREE.DoubleSide] },
      }),
    [low, curtain]
  )

  // From inside the shell (or where the near plane clips it) a ray leaves by
  // a back face that can lie anywhere, past the globe, so there the band
  // between the caps is drawn too (tides-01v.8.2). Its ovals never reach it.
  const [north, south, band] = useMemo(() => {
    const r = radius * SHELL_OUTER
    return [
      new THREE.SphereGeometry(r, 96, 32, 0, Math.PI * 2, 0, CAP_THETA),
      new THREE.SphereGeometry(r, 96, 32, 0, Math.PI * 2, Math.PI - CAP_THETA, CAP_THETA),
      new THREE.SphereGeometry(r, 96, 16, 0, Math.PI * 2, CAP_THETA, Math.PI - 2 * CAP_THETA),
    ]
  }, [radius])
  const bandMesh = useRef<THREE.Mesh>(null)

  useEffect(() => () => material.dispose(), [material])
  useEffect(
    () => () => {
      north.dispose()
      south.dispose()
      band.dispose()
    },
    [north, south, band]
  )
  useEffect(() => {
    if (!real) {
      kpFeed.deactivate()
      ovationFeed.deactivate()
    }
  }, [real])

  useFrame((state, delta) => {
    const { timestamp, jumpDate } = useStore.getState()
    const shader = mesh.current?.material as THREE.ShaderMaterial | undefined
    if (timestamp == null || !shader) return
    const u = shader.uniforms

    let target = DEFAULT_KP
    let nowcastTarget = 0
    if (real) {
      const jumpTo = jumpDate?.getTime() ?? null
      const wall = performance.now()
      const now = Date.now()
      target = kpFeed.tick(timestamp, jumpTo, wall, now) ?? DEFAULT_KP
      fit.current = ovationFeed.tick(timestamp, jumpTo, wall, now) ?? fit.current
      if (fit.current) nowcastTarget = ovationWeight(fit.current, jumpTo ?? timestamp)
    }
    kp.current += (target - kp.current) * ease(delta, KP_EASE_S)
    nowcast.current += (nowcastTarget - nowcast.current) * ease(delta, KP_EASE_S)
    if (nowcast.current < 0.001 && nowcastTarget === 0) nowcast.current = 0
    if (
      !(Math.abs(kp.current - tableKp.current) < 0.005) ||
      !(Math.abs(nowcast.current - tableNowcast.current) < 0.005) ||
      tableFit.current !== fit.current
    ) {
      tableKp.current = kp.current
      tableNowcast.current = nowcast.current
      tableFit.current = fit.current
      ovalTable(kp.current, table.current)
      if (fit.current && nowcast.current > 0) {
        blendOvalTable(table.current, fit.current, nowcast.current)
      }
      ;(u.uOval.value as THREE.Vector4[]).forEach((v, i) => v.fromArray(table.current, i * 4))
    }

    u.uInner.value = radius * SHELL_INNER
    u.uOuter.value = radius * SHELL_OUTER
    u.uGround.value = radius
    // ShipController's frame (same priority, mounted first) has already
    // placed the camera.
    if (bandMesh.current) {
      bandMesh.current.visible = withinShellReach(mesh.current!, state.camera, u.uOuter.value)
      if (glowBand.current) glowBand.current.visible = bandMesh.current.visible
    }
    // Storm cues (red tops, folding) follow the nowcast's activity too.
    u.uKp.value = fit.current
      ? kp.current + nowcast.current * (fit.current.kp - kp.current)
      : kp.current
    // Wall-clock, so the shimmer runs at the same pace at any time speed.
    u.uTime.value = state.clock.elapsedTime
    // Before any View draws (they render at priority 1), so the table's
    // target switch never splits a View's pass (a tile flush on the phone's
    // GPU); the other View's call finds it done. The shell meshes always
    // draw while this is mounted, so there is no frame to skip.
    curtain?.bake(u.uTime.value)
    sunDirectionLocal(timestamp, u.uSun.value)
    // Ease the daily sway out (and back) over a few frames rather than
    // popping when the speed changes.
    const step = lastTimestamp.current == null ? 0 : timestamp - lastTimestamp.current
    lastTimestamp.current = timestamp
    sway.current += (swayVisibility(step) - sway.current) * ease(delta, SWAY_EASE_S)
    steadyGeomagneticAxis(geomagneticAxis(timestamp, pole), sway.current, u.uPole.value)
  })

  // The curtains in the glow too, brighter and with a short march, so their
  // folds bloom (tides-64u.4). After the opaque stand-ins: Earth's hides the
  // far side's.
  const glow = useGlowOn()
  const glowMaterial = useMemo(() => (glow ? auroraGlowMaterial(material) : null), [material, glow])
  useEffect(() => () => glowMaterial?.dispose(), [glowMaterial])
  const glowGroup = useRef<THREE.Group>(null)
  const glowBand = useRef<THREE.Mesh>(null)
  useGlowSource(glowGroup, GLOW_ORDER.additive)
  const pickGlowFaces: THREE.Object3D['onBeforeRender'] = (_renderer, _scene, camera, geometry, shader) => {
    pickShellFaces(mesh.current!, shader, camera)
    setGain(shader, AURORA_GAIN * AURORA_GLOW_GAIN)
    drawIfSeen(mesh.current!, shader, camera, geometry)
  }

  // The meshes share the material and the Earth's frame.
  const pickFaces: THREE.Object3D['onBeforeRender'] = (_renderer, _scene, camera, geometry, shader) => {
    pickShellFaces(mesh.current!, shader, camera)
    setGain(shader, AURORA_GAIN)
    drawIfSeen(mesh.current!, shader, camera, geometry)
  }

  return (
    <group>
      <mesh
        ref={mesh}
        geometry={north}
        material={material}
        renderOrder={AURORA_RENDER_ORDER}
        raycast={noRaycast}
        onBeforeRender={pickFaces}
        onAfterRender={drawWhole}
      />
      <mesh
        geometry={south}
        material={material}
        renderOrder={AURORA_RENDER_ORDER}
        raycast={noRaycast}
        onBeforeRender={pickFaces}
        onAfterRender={drawWhole}
      />
      <mesh
        ref={bandMesh}
        geometry={band}
        material={material}
        visible={false}
        renderOrder={AURORA_RENDER_ORDER}
        raycast={noRaycast}
        onBeforeRender={pickFaces}
        onAfterRender={drawWhole}
      />
      {glowMaterial && (
        <group ref={glowGroup}>
          {[north, south, band].map((geometry, i) => (
            <mesh
              key={i}
              ref={i === 2 ? glowBand : undefined}
              layers={GLOW_LAYER}
              geometry={geometry}
              material={glowMaterial}
              visible={i !== 2}
              raycast={noRaycast}
              onBeforeRender={pickGlowFaces}
              onAfterRender={drawWhole}
            />
          ))}
        </group>
      )}
    </group>
  )
}
